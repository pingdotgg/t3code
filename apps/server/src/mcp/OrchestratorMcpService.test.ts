import { resultFingerprint } from "../orchestration-v2/taskResultReadEvidence.ts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { GitCommandError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isLiveSubagentShell,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpFailure,
  type OrchestratorMcpListScheduledTasksInput,
  OrchestratorMcpModelOption,
  OrchestratorMcpProviderCapability,
  OrchestratorMcpTarget,
} from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ScheduledTaskError,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import { isReasoningEffortOption } from "@t3tools/contracts/model";
import { acpProviderOptionDescriptors } from "@t3tools/provider-acp/server/sessionConfig";
import { piModelCapabilities } from "@t3tools/provider-pi/server/modelCapabilities";
import { BUNDLED_MODEL_MANIFEST } from "../provider/ModelManifest.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { formatThreadLink, hostedThreadLink } from "@t3tools/shared/threadLinks";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- A real git remote is the push fixture.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The push fixture's temp folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The push fixture's temp folder.
import * as NodePath from "node:path";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import { originalDemandId } from "../orchestration-v2/demandId.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { linkedQuotaProof } from "../orchestration-v2/AutoQuotaRouting.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorThreadAboveModeLimitError,
} from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { buildUnavailableProviderSnapshot } from "../provider/unavailableProviderSnapshot.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as CommandRunner from "../commandRunner/CommandRunner.ts";
import { PUSH_POLL_INTERVAL } from "../git/supersededHead.ts";
import * as MachinePlacement from "../peer/MachinePlacement.ts";
import { withIsolatedMachineChecks } from "../peer/MachinePlacement.testkit.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as AccountRouting from "../orchestration-v2/AccountRouting.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RepoConcurrencyAdmission from "../peer/RepoConcurrencyAdmission.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as ReviewAssignmentRegistry from "./ReviewAssignmentRegistry.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { resolveRuntimeMode } from "./delegatedTaskModes.ts";
import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const encodeCapabilities = Schema.encodeEffect(OrchestratorMcpCapabilitiesResult);
// main before usageLimited: the same fields, with only an optional string reset.
const { usageLimited: _usageLimited, ...shippedFields } = OrchestratorMcpProviderCapability.fields;
const shippedResult = Schema.Struct({
  ...OrchestratorMcpCapabilitiesResult.fields,
  providers: Schema.Array(
    Schema.Struct({
      ...shippedFields,
      limitedUntil: Schema.optional(Schema.String),
      models: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          label: Schema.optional(Schema.String),
          options: Schema.optional(Schema.Array(OrchestratorMcpModelOption)),
        }),
      ),
    }),
  ),
});
const decodeShippedCapabilities = Schema.decodeEffect(shippedResult);

const decodeTarget = Schema.decodeUnknownEffect(OrchestratorMcpTarget);
const decodeDelegateInput = Schema.decodeEffect(OrchestratorMcpDelegateTaskInput);

const layerOrchestratorServiceWithGit = (
  git: Partial<GitVcsDriver.GitVcsDriver["Service"]>,
  memory = MemoryAdmission.layerTest(),
  links: ReadonlyArray<PeerLinkSummary> = [],
) =>
  OrchestratorMcpService.layer.pipe(
    Layer.provide(
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        isNonGitProject: () => Effect.succeed(false),
      }),
    ),
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        // Unless a test says otherwise, a project is no repository and a checkout is its folder.
        listWorktreePaths: (cwd) =>
          Effect.fail(
            new GitCommandError({
              operation: "GitVcsDriver.test",
              command: "git worktree list",
              cwd,
              detail: "Not a git repository.",
            }),
          ),
        ...git,
      }),
    ),
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({ list: Effect.succeed(links) })),
    Layer.provide(Layer.mock(CommandRunner.CommandRunner)({})),
    Layer.provide(memory),
    Layer.provide(NodeCrypto.layer),
  );
const layerOrchestratorService = layerOrchestratorServiceWithGit({});

describe("OrchestratorMcpService", () => {
  it.effect.each([
    { prior: null, matchingProvider: true, recordsObservation: true },
    { prior: "failed", matchingProvider: true, recordsObservation: true },
    { prior: "completed", matchingProvider: true, recordsObservation: false },
    { prior: "failed", matchingProvider: false, recordsObservation: false },
  ] as const)(
    "command task status records a later observation after $prior with matching provider $matchingProvider",
    ({ prior, matchingProvider, recordsObservation }) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:mcp-command-observer");
        const taskId = NodeId.make("node:mcp-command-observer");
        const previous = RunId.make("run:mcp-command-first-observer");
        const current = RunId.make("run:mcp-command-next-observer");
        const providerInstanceId = ProviderInstanceId.make("codex");
        const at = DateTime.subtract(yield* DateTime.now, { minutes: 3 });
        const observations = yield* Ref.make<ReadonlyArray<RunId | null>>([]);
        const parent = {
          thread: { id: threadId },
          runs: [
            ...(prior === null
              ? []
              : [
                  {
                    id: previous,
                    status: prior,
                    ordinal: 1,
                    threadId,
                    // The same run read this result before its provider restarted on a new attempt.
                    requestedAt: DateTime.subtract(at, { minutes: 1 }),
                    activeAttemptId: RunAttemptId.make("attempt:mcp-command-restart"),
                    startedAt: DateTime.add(at, { minutes: 1 }),
                    completedAt: DateTime.add(at, { minutes: 2 }),
                  },
                ]),
            {
              id: current,
              status: "running",
              ordinal: 2,
              providerInstanceId,
              threadId,
              activeAttemptId: null,
            },
          ],
          subagents: [
            {
              id: taskId,
              threadId,
              childThreadId: null,
              origin: "app_owned",
              command: { command: "printf result", cwd: "/workspace", logPath: "/log" },
              providerInstanceId,
              status: "completed",
              result: "command result",
              completedAt: at,
              updatedAt: at,
              completionDelivery: {
                state: "acknowledged",
                observedByRunId: prior === null ? null : previous,
                ...(prior !== null && {
                  observedAt: DateTime.formatIso(at),
                  resultFingerprint: resultFingerprint("command result"),
                }),
              },
            },
          ],
        } as unknown as OrchestrationV2ThreadProjection;
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            getThreadRecords: () => Effect.succeed(parent),
            dispatch: (command) =>
              Effect.gen(function* () {
                assert.equal(command.type, "delegated_task.completion-delivery.observe");
                if (command.type === "delegated_task.completion-delivery.observe") {
                  assert.equal(command.source, "explicit");
                  assert.equal(command.threadId, threadId);
                  assert.equal(command.taskId, taskId);
                  yield* Ref.update(observations, (ids) => [...ids, command.observedByRunId]);
                }
                return {} as never;
              }),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-command-observer"),
          requestNamespace: "provider-session:mcp-command-observer",
          thread: {
            threadId,
            providerSessionId: "provider-session:mcp-command-observer",
            providerInstanceId: matchingProvider
              ? providerInstanceId
              : ProviderInstanceId.make("claude"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.taskStatus(scope, taskId);
          assert.equal(result.summary, "command result");
          assert.deepEqual(yield* Ref.get(observations), recordsObservation ? [current] : []);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect("retries terminal acknowledgement with a fresh command id", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-ack-parent");
      const childThreadId = ThreadId.make("thread:mcp-ack-child");
      const childRunId = RunId.make("run:mcp-ack-child");
      const taskId = NodeId.make("node:mcp-ack-task");
      const resultTransferId = ContextTransferId.make("transfer:mcp-ack-result");
      const acknowledgementCommandIds = yield* Ref.make<ReadonlyArray<string>>([]);
      const acknowledgementAttempts = yield* Ref.make(0);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [
          {
            id: RunId.make("run:mcp-ack-parent"),
            status: "running",
            ordinal: 1,
            threadId: parentThreadId,
            providerInstanceId: ProviderInstanceId.make("codex"),
            activeAttemptId: null,
          },
        ],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            title: "Merge",
            driver: "codex",
            model: "gpt-5.6-terra",
            result: "terminal result",
            status: "completed",
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [
          {
            id: childRunId,
            ordinal: 1,
            status: "completed",
            startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
          {
            id: RunId.make("run:mcp-ack-continuation"),
            ordinal: 2,
            status: "failed",
            startedAt: DateTime.makeUnsafe("2026-10-03T10:02:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
          },
        ],
        contextTransfers: [
          {
            id: resultTransferId,
            type: "subagent_result",
            sourceThreadId: childThreadId,
            targetThreadId: parentThreadId,
            sourcePoint: { runId: childRunId },
          },
        ],
        messages: [
          {
            id: MessageId.make("message:mcp-ack-result"),
            runId: childRunId,
            role: "assistant",
            text: "terminal result",
            createdAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
            updatedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
        ],
        turnItems: [],
        subagents: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      let hasNestedWork = true;
      let settleAfterTaskRead = false;
      let parentActive = true;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: (threadId) =>
            Effect.sync(() => {
              if (threadId !== parentThreadId) {
                return hasNestedWork
                  ? {
                      ...childProjection,
                      contextTransfers: [],
                      subagents: [
                        { ...parentProjection.subagents[0]!, status: "running" as const },
                      ],
                    }
                  : childProjection;
              }
              const snapshot = hasNestedWork
                ? {
                    ...parentProjection,
                    subagents: parentProjection.subagents.map((task) => ({
                      ...task,
                      result: null,
                      status: "running" as const,
                    })),
                  }
                : {
                    ...parentProjection,
                    runs: parentActive ? parentProjection.runs : [],
                  };
              if (settleAfterTaskRead) {
                settleAfterTaskRead = false;
                hasNestedWork = false;
              }
              return snapshot;
            }),
          delegatedTaskResultPending: () => Effect.succeed(false),
          dispatch: (command) =>
            Ref.update(acknowledgementCommandIds, (commandIds) => [
              ...commandIds,
              String(command.commandId),
            ]).pipe(
              Effect.andThen(Ref.updateAndGet(acknowledgementAttempts, (count) => count + 1)),
              Effect.flatMap((attempt) =>
                attempt === 1
                  ? Effect.fail(new Error("simulated acknowledgement failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-ack"),
        requestNamespace: "provider-session:mcp-ack",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-ack",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const pending = yield* service.taskStatus(scope, taskId);
        assert.equal(pending.status, "running");
        assert.equal(pending.workState, "waiting_for_children");
        assert.isNull(pending.summary);
        assert.isNull(pending.resultContextTransferId);
        assert.equal(yield* Ref.get(acknowledgementAttempts), 0);
        hasNestedWork = false;
        const error = yield* service.taskStatus(scope, taskId).pipe(Effect.flip);
        assert.equal(error.code, "orchestration_error");

        // Completion lands after task selection, before the remaining parent/child reads.
        hasNestedWork = true;
        settleAfterTaskRead = true;
        const result = yield* service.taskStatus(scope, taskId);
        assert.equal(result.status, "completed");
        assert.equal(result.summary, "terminal result");
        assert.equal(result.latestTerminalRunId, childRunId);
        assert.equal(result.latestTerminalStatus, "completed");
        assert.equal(result.resultContextTransferId, resultTransferId);
        const commandIds = yield* Ref.get(acknowledgementCommandIds);
        assert.equal(commandIds.length, 2);
        assert.notEqual(commandIds[0], commandIds[1]);

        const missing = yield* service
          .taskStatus(scope, NodeId.make("node:mcp-ack-missing"))
          .pipe(Effect.flip);
        assert.equal(missing.code, "task_not_found");
        assert.include(missing.message, "No delegated task with id node:mcp-ack-missing");
        assert.include(missing.message, `${taskId} (Merge)`);
        parentActive = false;
        assert.equal((yield* service.taskStatus(scope, taskId)).summary, "terminal result");
        assert.deepEqual(yield* Ref.get(acknowledgementCommandIds), commandIds);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("acknowledges only the terminal result a read returned", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-ack-race-parent");
      const childThreadId = ThreadId.make("thread:mcp-ack-race-child");
      const childRunId = RunId.make("run:mcp-ack-race-child");
      const taskId = NodeId.make("node:mcp-ack-race-task");
      const observedFingerprints = yield* Ref.make<ReadonlyArray<string>>([]);
      const task = {
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        title: "Merge",
        driver: "codex",
        model: "gpt-5.6-terra",
        completionDelivery: { state: "pending" },
      };
      // The first read selects the task before its row records a result; by the reread a newer
      // result than the one in the child's messages has settled.
      let parentReads = 0;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: (threadId) =>
            Effect.sync(() => {
              if (threadId !== parentThreadId) {
                return {
                  thread: { id: childThreadId, title: "Child" },
                  runs: [
                    {
                      id: childRunId,
                      ordinal: 1,
                      status: "completed",
                      startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
                      completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
                    },
                  ],
                  contextTransfers: [],
                  messages: [
                    {
                      id: MessageId.make("message:mcp-ack-race-result"),
                      runId: childRunId,
                      role: "assistant",
                      text: "returned result",
                      createdAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
                      updatedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
                    },
                  ],
                  turnItems: [],
                  subagents: [],
                  providerThreads: [],
                  providerTurns: [],
                  runtimeRequests: [],
                } as unknown as OrchestrationV2ThreadProjection;
              }
              parentReads++;
              return {
                thread: { id: parentThreadId },
                runs: [
                  {
                    id: RunId.make("run:mcp-ack-race-parent"),
                    status: "running",
                    ordinal: 1,
                    threadId: parentThreadId,
                    providerInstanceId: ProviderInstanceId.make("codex"),
                    activeAttemptId: null,
                  },
                ],
                contextTransfers: [],
                subagents: [
                  parentReads === 1
                    ? { ...task, result: null, status: "running" }
                    : { ...task, result: "newer result", status: "completed" },
                ],
              } as unknown as OrchestrationV2ThreadProjection;
            }),
          delegatedTaskResultPending: () => Effect.succeed(false),
          dispatch: (command) =>
            Ref.update(observedFingerprints, (fingerprints) =>
              command.type === "delegated_task.completion-delivery.observe"
                ? [...fingerprints, command.resultFingerprint]
                : fingerprints,
            ).pipe(Effect.as({} as never)),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-ack-race"),
        requestNamespace: "provider-session:mcp-ack-race",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-ack-race",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const stale = yield* service.taskStatus(scope, taskId);
        assert.equal(stale.status, "completed");
        assert.equal(stale.summary, "returned result");
        assert.deepEqual(yield* Ref.get(observedFingerprints), []);

        const current = yield* service.taskStatus(scope, taskId);
        assert.equal(current.summary, "newer result");
        assert.deepEqual(yield* Ref.get(observedFingerprints), [resultFingerprint("newer result")]);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("does not acknowledge a reread result that ended with another status", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-ack-status-parent");
      const childThreadId = ThreadId.make("thread:mcp-ack-status-child");
      const childRunId = RunId.make("run:mcp-ack-status-child");
      const taskId = NodeId.make("node:mcp-ack-status-task");
      const observedFingerprints = yield* Ref.make<ReadonlyArray<string>>([]);
      const task = {
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        title: "Merge",
        driver: "codex",
        model: "gpt-5.6-terra",
        completionDelivery: { state: "pending" },
      };
      // The read returns the child's completed run; by the reread the row has settled with the
      // same text but as failed, which the caller was never told.
      let parentReads = 0;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: (threadId) =>
            Effect.sync(() => {
              if (threadId !== parentThreadId) {
                return {
                  thread: { id: childThreadId, title: "Child" },
                  runs: [
                    {
                      id: childRunId,
                      ordinal: 1,
                      status: "completed",
                      startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
                      completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
                    },
                  ],
                  contextTransfers: [],
                  messages: [
                    {
                      id: MessageId.make("message:mcp-ack-status-result"),
                      runId: childRunId,
                      role: "assistant",
                      text: "same result",
                      createdAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
                      updatedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
                    },
                  ],
                  turnItems: [],
                  subagents: [],
                  providerThreads: [],
                  providerTurns: [],
                  runtimeRequests: [],
                } as unknown as OrchestrationV2ThreadProjection;
              }
              parentReads++;
              return {
                thread: { id: parentThreadId },
                runs: [
                  {
                    id: RunId.make("run:mcp-ack-status-parent"),
                    status: "running",
                    ordinal: 1,
                    threadId: parentThreadId,
                    providerInstanceId: ProviderInstanceId.make("codex"),
                    activeAttemptId: null,
                  },
                ],
                contextTransfers: [],
                subagents: [
                  parentReads === 1
                    ? { ...task, result: null, status: "running" }
                    : { ...task, result: "same result", status: "failed" },
                ],
              } as unknown as OrchestrationV2ThreadProjection;
            }),
          delegatedTaskResultPending: () => Effect.succeed(false),
          dispatch: (command) =>
            Ref.update(observedFingerprints, (fingerprints) =>
              command.type === "delegated_task.completion-delivery.observe"
                ? [...fingerprints, command.resultFingerprint]
                : fingerprints,
            ).pipe(Effect.as({} as never)),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-ack-status"),
        requestNamespace: "provider-session:mcp-ack-status",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-ack-status",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const returned = yield* service.taskStatus(scope, taskId);
        assert.equal(returned.status, "completed");
        assert.equal(returned.summary, "same result");
        assert.deepEqual(yield* Ref.get(observedFingerprints), []);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("reports a restart-cut child as working until its continuation settles", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-restart-parent");
      const childThreadId = ThreadId.make("thread:mcp-restart-child");
      const taskId = NodeId.make("node:mcp-restart-task");
      const cutRunId = RunId.make("run:mcp-restart-child");
      const continuationRunId = RunId.make("run:mcp-restart-continuation");
      const dispatched = yield* Ref.make(0);
      let publishedResult: string | null = null;
      let awaitsRestart = true;
      let readFails = true;
      const parentProjection = () =>
        ({
          thread: { id: parentThreadId },
          runs: [
            {
              id: RunId.make("run:mcp-restart-parent"),
              activeAttemptId: null,
              providerInstanceId: ProviderInstanceId.make("codex"),
              threadId: parentThreadId,
              ordinal: 1,
              status: "running",
            },
          ],
          contextTransfers: [],
          subagents: [
            {
              id: taskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId,
              driver: "codex",
              model: "gpt-5.6-terra",
              status: publishedResult === null ? "running" : "cancelled",
              result: publishedResult,
              completionDelivery: { state: "pending" },
            },
          ],
        }) as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [
          {
            id: cutRunId,
            ordinal: 1,
            status: "cancelled",
            delegatedTaskId: taskId,
            startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
          },
          { id: RunId.make("run:mcp-restart-later"), ordinal: 2, status: "running" },
        ],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
        turnItems: [],
      } as unknown as OrchestrationV2ThreadProjection;
      let childRuns = childProjection.runs;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection()
                : { ...childProjection, runs: childRuns },
            ),
          delegatedTaskResultPending: () =>
            readFails
              ? Effect.fail(new OrchestratorProjectionError({ threadId: childThreadId }))
              : Effect.succeed(awaitsRestart),
          dispatch: () => Ref.update(dispatched, (count) => count + 1).pipe(Effect.as({} as never)),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-restart"),
        requestNamespace: "provider-session:mcp-restart",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-restart",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const failed = yield* service.taskStatus(scope, taskId).pipe(Effect.flip);
        assert.equal(failed.code, "orchestration_error");
        assert.equal(yield* Ref.get(dispatched), 0);
        readFails = false;
        const held = yield* service.taskStatus(scope, taskId);
        assert.equal(held.status, "running");
        assert.equal(held.workState, "working");
        assert.isNull(held.summary);
        assert.isNull(held.latestTerminalRunId);
        assert.isNull(held.latestTerminalStatus);
        assert.equal(yield* Ref.get(dispatched), 0);

        const continuationRun = {
          id: continuationRunId,
          ordinal: 3,
          status: "running",
          delegatedTaskId: taskId,
          startedAt: DateTime.makeUnsafe("2026-10-03T10:06:00Z"),
          restartContinuationOfRunId: cutRunId,
        } as unknown as (typeof childRuns)[number];
        childRuns = [...childProjection.runs, continuationRun];
        const continuing = yield* service.taskStatus(scope, taskId);
        assert.equal(continuing.status, "running");
        assert.isNull(continuing.latestTerminalRunId);
        assert.isNull(continuing.latestTerminalStatus);

        // A second restart cut the continuation, and its own continuation declined.
        childRuns = [
          ...childProjection.runs,
          {
            ...continuationRun,
            status: "cancelled",
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
        ];
        awaitsRestart = false;
        const settled = yield* service.taskStatus(scope, taskId);
        assert.equal(settled.status, "cancelled");
        assert.equal(settled.latestTerminalRunId, continuationRunId);
        assert.equal(settled.latestTerminalStatus, "cancelled");
        assert.equal(yield* Ref.get(dispatched), 0);
        publishedResult = "The child was cancelled.";
        const published = yield* service.taskStatus(scope, taskId);
        assert.equal(published.summary, publishedResult);
        assert.equal(yield* Ref.get(dispatched), 1);

        // A continuation cancelled before it started leaves the cut run as the result.
        childRuns = [
          ...childProjection.runs,
          { ...continuationRun, status: "cancelled", startedAt: null },
        ];
        const unstarted = yield* service.taskStatus(scope, taskId);
        assert.equal(unstarted.latestTerminalRunId, cutRunId);
        assert.equal(unstarted.latestTerminalStatus, "cancelled");

        // That unstarted continuation was itself continued, so the whole chain is still live.
        childRuns = [
          ...childProjection.runs,
          { ...continuationRun, status: "cancelled", startedAt: null },
          {
            ...continuationRun,
            id: RunId.make("run:mcp-restart-continuation-2"),
            ordinal: 4,
            restartContinuationOfRunId: continuationRunId,
          },
        ];
        const chained = yield* service.taskStatus(scope, taskId);
        assert.isNull(chained.latestTerminalRunId);
        assert.isNull(chained.latestTerminalStatus);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("reports a child run the provider has not started yet as starting", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-starting-parent");
      const childThreadId = ThreadId.make("thread:mcp-starting-child");
      const childRunId = RunId.make("run:mcp-starting-child");
      const taskId = NodeId.make("node:mcp-starting-task");
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            status: "running",
            result: null,
            completionDelivery: null,
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      let providerStarted = false;
      const childProjection = () =>
        ({
          thread: { id: childThreadId, title: "Child task" },
          runs: [
            {
              id: childRunId,
              ordinal: 1,
              status: providerStarted ? "running" : "starting",
              startedAt: providerStarted ? DateTime.makeUnsafe("2026-10-24T10:00:00Z") : null,
              delegatedTaskId: taskId,
            },
          ],
          contextTransfers: [],
          messages: [],
          subagents: [],
          providerThreads: [{ status: "not_loaded", pendingBackgroundTasks: [] }],
          providerTurns: [],
          runtimeRequests: [],
          turnItems: [],
        }) as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection()),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-starting"),
        requestNamespace: "provider-session:mcp-starting",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-starting",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service.taskStatus(scope, taskId);
        assert.equal(waiting.status, "starting");
        assert.equal(waiting.workState, "working");
        assert.equal(waiting.childRunId, childRunId);
        providerStarted = true;
        const started = yield* service.taskStatus(scope, taskId);
        assert.equal(started.status, "running");
        assert.equal(started.workState, "working");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("takes a silent run's report only from the same task's earlier runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-report-parent");
      const childThreadId = ThreadId.make("thread:mcp-report-child");
      const taskA = NodeId.make("node:mcp-report-task-a");
      const taskB = NodeId.make("node:mcp-report-task-b");
      const silent = "Child task completed without an assistant result.";
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [taskA, taskB].map((id) => ({
          id,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          driver: "codex",
          model: "gpt-5.6-terra",
          status: "running",
          result: null,
          completionDelivery: null,
        })),
      } as unknown as OrchestrationV2ThreadProjection;
      const run = (ordinal: number, delegatedTaskId: NodeId) => ({
        id: RunId.make(`run:mcp-report-${ordinal}`),
        ordinal,
        status: "completed",
        delegatedTaskId,
        startedAt: DateTime.makeUnsafe(`2026-10-24T10:0${ordinal}:00Z`),
        completedAt: DateTime.makeUnsafe(`2026-10-24T10:0${ordinal}:30Z`),
      });
      const runs = [run(1, taskA), run(2, taskA), run(3, taskB)];
      let reports: ReadonlyArray<readonly [number, string]> = [];
      // The mock ignores run filters, so every report is loaded whichever runs are asked for.
      const childProjection = () =>
        ({
          thread: { id: childThreadId, title: "Child task" },
          runs,
          contextTransfers: [],
          messages: reports.map(([ordinal, text]) => ({
            id: MessageId.make(`message:mcp-report-${ordinal}`),
            runId: runs[ordinal - 1]!.id,
            role: "assistant",
            text,
            createdAt: runs[ordinal - 1]!.completedAt,
            updatedAt: runs[ordinal - 1]!.completedAt,
          })),
          subagents: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
          turnItems: [],
        }) as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection()),
          delegatedTaskResultPending: () => Effect.succeed(false),
          dispatch: () => Effect.succeed({} as never),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-report"),
        requestNamespace: "provider-session:mcp-report",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-report",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        // Task A reported, then a run queued behind the report ended without text.
        reports = [[1, "REPORT-A"]];
        const reported = yield* service.taskStatus(scope, taskA);
        assert.equal(reported.status, "completed");
        assert.equal(reported.summary, "REPORT-A");
        assert.equal(reported.latestTerminalRunId, runs[2]!.id);
        assert.equal(reported.latestTerminalSummary, silent);
        assert.equal((yield* service.taskStatus(scope, taskB)).summary, silent);

        // A later task's report is not the result of a task that said nothing.
        reports = [[3, "REPORT-B"]];
        const quiet = yield* service.taskStatus(scope, taskA);
        assert.equal(quiet.summary, silent);
        assert.equal(quiet.latestTerminalSummary, "REPORT-B");
        assert.equal((yield* service.taskStatus(scope, taskB)).summary, "REPORT-B");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("tells the parent to end its turn only while its task still runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-next-parent");
      const childThreadId = ThreadId.make("thread:mcp-next-child");
      const taskId = NodeId.make("node:mcp-next-task");
      let finished = false;
      let firstRun = false;
      let pendingRequest: "live" | "message" | null = null;
      const parentProjection = () =>
        ({
          thread: { id: parentThreadId },
          runs: [],
          contextTransfers: [],
          subagents: [
            {
              id: taskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId,
              driver: "codex",
              model: "gpt-5.6-terra",
              status: finished ? "completed" : "running",
              result: finished ? "done" : null,
              completionDelivery: { state: "pending" },
            },
          ],
        }) as unknown as OrchestrationV2ThreadProjection;
      const childRun = () => ({
        id: RunId.make("run:mcp-next-child"),
        ordinal: 1,
        status: finished && !firstRun ? ("completed" as const) : ("running" as const),
        // A task's first run is untagged; the child's fork node names the task.
        ...(firstRun ? {} : { delegatedTaskId: taskId }),
      });
      const childProjection = () =>
        ({
          thread: {
            id: childThreadId,
            title: "Child task",
            forkedFrom: { type: "node", nodeId: taskId },
          },
          runs: [childRun()],
          contextTransfers: [],
          messages: [],
          subagents: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests:
            pendingRequest === null
              ? []
              : [
                  {
                    kind: "user_input",
                    status: "pending",
                    responseCapability: { type: pendingRequest },
                  },
                ],
          nodes: [],
          turnItems: [],
        }) as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection() : childProjection()),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          getProjectThreadRecords: () => Effect.succeed(childProjection()),
          waitForThread: () =>
            Effect.succeed({
              threadId: childThreadId,
              run: childRun() as unknown as OrchestrationV2ThreadProjection["runs"][number],
              timedOut: !finished || firstRun,
            }),
          dispatch: () => Effect.succeed({} as never),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-next"),
        requestNamespace: "provider-session:mcp-next",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-next",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const running = yield* service.taskStatus(scope, taskId);
        assert.equal(running.status, "running");
        assert.equal(running.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        const waiting = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(waiting.timedOut);
        assert.equal(waiting.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // A child waiting on a question or approval needs an answer, not a wake.
        pendingRequest = "live";
        const asking = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(asking.timedOut);
        assert.notProperty(asking, "next");

        // A question answered by message does not stop the child.
        pendingRequest = "message";
        const working = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(working.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        pendingRequest = null;

        firstRun = true;
        const first = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(first.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // An untagged run after the task has its result is no longer that task.
        finished = true;
        const followUp = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(followUp.timedOut);
        assert.notProperty(followUp, "next");
        firstRun = false;

        const completed = yield* service.taskStatus(scope, taskId);
        assert.equal(completed.status, "completed");
        assert.notProperty(completed, "next");
        const waited = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(waited.status, "completed");
        assert.notProperty(waited, "next");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("reports a command that waits for memory as queued, saying why", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-queued-command");
      const taskId = NodeId.make("node:mcp-queued-command");
      const waiting = "Queued until this machine has memory for it: 1 GiB of 8 GiB is available.";
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: parentThreadId },
              runs: [],
              contextTransfers: [],
              subagents: [
                {
                  id: taskId,
                  threadId: parentThreadId,
                  origin: "app_owned",
                  childThreadId: null,
                  command: {
                    command: "vp run typecheck",
                    cwd: "/repo",
                    logPath: "/logs/output.log",
                    timeoutMinutes: 60,
                  },
                  driver: "command",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  model: null,
                  status: "pending",
                  progress: waiting,
                  result: null,
                  completionDelivery: { state: "pending" },
                },
              ],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-queued-command"),
        requestNamespace: "provider-session:mcp-queued-command",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-queued-command",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      const status = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.flatMap((service) => service.taskStatus(scope, taskId)),
        Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))),
      );
      assert.equal(status.status, "queued");
      assert.equal(status.workState, "working");
      assert.equal(status.summary, waiting);
    }),
  );

  it.effect("does not dispose delivery when a nonterminal task has no active child run", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-child");
      const taskId = NodeId.make("node:mcp-cancel-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.as({} as never),
            ),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel"),
        requestNamespace: "provider-session:mcp-cancel",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-unstarted-task" })
          .pipe(Effect.flip);
        assert.equal(error.code, "task_not_cancellable");
        assert.deepEqual(yield* Ref.get(dispatched), []);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect.each(["no runs", "a finished run"] as const)(
    "cancels an orphaned follow-up through its parent when the child has %s",
    (childState) =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-orphan-parent");
        const childThreadId = ThreadId.make("thread:mcp-orphan-child");
        const taskId = NodeId.make("node:mcp-orphan-task");
        const parentRunId = RunId.make("run:mcp-orphan-parent");
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const status = yield* Ref.make("running");
        const parentProjection = (taskStatus: string) =>
          ({
            thread: { id: parentThreadId },
            runs: [],
            contextTransfers: [],
            subagents: [
              {
                id: taskId,
                threadId: parentThreadId,
                runId: parentRunId,
                origin: "app_owned",
                childThreadId,
                driver: "codex",
                model: "gpt-5.6-terra",
                status: taskStatus,
                result: null,
                completionDelivery: { state: "pending" },
              },
            ],
          }) as unknown as OrchestrationV2ThreadProjection;
        // A finished run whose binding to the follow-up was lost.
        const childProjection = {
          thread: { id: childThreadId, title: "Child" },
          runs:
            childState === "no runs"
              ? []
              : [{ id: RunId.make("run:mcp-orphan-child"), ordinal: 1, status: "completed" }],
          contextTransfers: [],
          messages: [],
          subagents: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
          turnItems: [],
        } as unknown as OrchestrationV2ThreadProjection;
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            getThreadRecords: (threadId) =>
              threadId === parentThreadId
                ? Effect.map(Ref.get(status), parentProjection)
                : Effect.succeed(childProjection),
            getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
            listAppOwnedChildThreadIds: () => Effect.succeed([]),
            delegatedTaskResultPending: () => Effect.succeed(false),
            stopDelegatedTasks: () => Effect.void,
            cancelDelegatedTask: ({ command }) =>
              Ref.update(dispatched, (commands) => [...commands, command]),
            // The orchestrator's subagent.stop repair is covered in ThreadStop.test.ts.
            dispatch: (command) =>
              Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                Effect.andThen(
                  command.type === "subagent.stop" ? Ref.set(status, "cancelled") : Effect.void,
                ),
                Effect.as({} as never),
              ),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-orphan"),
          requestNamespace: "provider-session:mcp-orphan",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-orphan",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.cancelTask(scope, {
            taskId,
            clientRequestId: "cancel-orphan-task",
          });
          assert.deepEqual(result, { taskId, status: "cancelled" });
          const commands = yield* Ref.get(dispatched);
          // A child whose run finished can still run another turn's work, so it is stopped too.
          assert.deepEqual(
            commands.flatMap((command) =>
              command.type === "thread.stop" ? [command.threadId] : [],
            ),
            childState === "a finished run" ? [childThreadId] : [],
          );
          const stop = commands.find((command) => command.type === "subagent.stop");
          if (stop?.type !== "subagent.stop") return;
          assert.deepEqual(
            { threadId: stop.threadId, runId: stop.runId, subagentId: stop.subagentId },
            { threadId: parentThreadId, runId: parentRunId, subagentId: taskId },
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect("does not dispose delivery when the child stop fails", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [{ id: childRunId, status: "running" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(Effect.fail(new Error("simulated stop failure") as never)),
            ),
          stopDelegatedTasks: () => Effect.void,
          cancelDelegatedTask: ({ command, stopDescendants }) =>
            stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
              Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
              Effect.andThen(
                Effect.fail(
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: new Error("simulated stop failure"),
                  }) as never,
                ),
              ),
            ),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-failed"),
        requestNamespace: "provider-session:mcp-cancel-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-failed-task" })
          .pipe(Effect.flip);
        assert.equal(error.code, "task_not_cancellable");
        assert.equal(
          error.message,
          `Unable to stop delegated task ${taskId}: simulated stop failure`,
        );
        assert.deepEqual(
          (yield* Ref.get(dispatched)).map((command) => (command as { type: string }).type),
          ["thread.stop"],
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("disposes the wakes of follow-ups the cancel stops with their child", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-follow-up-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-follow-up-child");
      const taskId = NodeId.make("node:mcp-cancel-follow-up-task");
      const followUpId = NodeId.make("node:mcp-cancel-follow-up");
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const task = (id: NodeId, child: ThreadId, state: string, status: string) => ({
        id,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId: child,
        driver: "codex",
        model: "gpt-5.6-terra",
        status,
        result: null,
        completionDelivery: { state },
      });
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          task(taskId, childThreadId, "acknowledged", "completed"),
          task(followUpId, childThreadId, "pending", "running"),
          task(
            NodeId.make("node:mcp-cancel-follow-up-other"),
            ThreadId.make("thread:mcp-cancel-follow-up-other-child"),
            "pending",
            "running",
          ),
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [{ id: RunId.make("run:mcp-cancel-follow-up"), status: "running" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          cancelDelegatedTask: ({ command, stopDescendants }) =>
            stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
              Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.as({} as never),
            ),
          stopDelegatedTasks: () => Effect.void,
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-follow-up"),
        requestNamespace: "provider-session:mcp-cancel-follow-up",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-follow-up",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* service.cancelTask(scope, { taskId, clientRequestId: "cancel-follow-up" });
        assert.deepEqual(
          (yield* Ref.get(dispatched)).flatMap((command) =>
            command.type === "delegated_task.completion-delivery.dispose" ? [command.taskId] : [],
          ),
          [taskId, followUpId],
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("returns cancel requested when post-stop disposal fails", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [{ id: childRunId, status: "running" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                command.type === "delegated_task.completion-delivery.dispose"
                  ? Effect.fail(new Error("simulated disposal failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
          stopDelegatedTasks: () => Effect.void,
          cancelDelegatedTask: ({ command, stopDescendants }) =>
            stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
              Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
            ),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.cancelTask(scope, {
          taskId,
          clientRequestId: "cancel-dispose-failed-task",
        });
        assert.equal(result.status, "cancel_requested");
        assert.deepEqual(
          (yield* Ref.get(dispatched)).map((command) => (command as { type: string }).type),
          ["thread.stop", "delegated_task.completion-delivery.dispose"],
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect(
    "reports the dispatch cause instead of the generic wrapper when disposing a finished task's completion delivery fails",
    () =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-cause-parent");
        const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-cause-child");
        const taskId = NodeId.make("node:mcp-cancel-dispose-cause-task");
        const parentProjection = {
          thread: { id: parentThreadId },
          runs: [],
          contextTransfers: [],
          subagents: [
            {
              id: taskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId,
              driver: "codex",
              model: "gpt-5.6-terra",
              status: "completed",
              result: "Done.",
              completionDelivery: { state: "pending" },
            },
          ],
        } as unknown as OrchestrationV2ThreadProjection;
        const childProjection = {
          thread: { id: childThreadId, title: "Child" },
          runs: [],
          contextTransfers: [],
          messages: [],
          subagents: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
        } as unknown as OrchestrationV2ThreadProjection;
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            getThreadRecords: (threadId) =>
              Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
            getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
            listAppOwnedChildThreadIds: () => Effect.succeed([]),
            stopDelegatedTasks: () => Effect.void,
            cancelDelegatedTask: () => Effect.void,
            dispatch: (command) =>
              command.type === "delegated_task.completion-delivery.dispose"
                ? Effect.fail(
                    new OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause: new Error("refused by the orchestrator"),
                    }) as never,
                  )
                : Effect.succeed({} as never),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-cause"),
          requestNamespace: "provider-session:mcp-cancel-dispose-cause",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-cancel-dispose-cause",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const error = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service
            .cancelTask(scope, { taskId, clientRequestId: "cancel-dispose-dispatch-cause" })
            .pipe(Effect.flip);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
        assert.equal(error.code, "orchestration_error");
        assert.equal(
          error.message,
          `Unable to dispose delegated task ${taskId} completion delivery: refused by the orchestrator`,
        );
      }),
  );

  it.effect("refuses to cancel a task whose child now runs above the parent's modes", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId, runtimeMode: "approval-required", interactionMode: "plan" },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId, title: "Child" },
        runs: [{ id: childRunId, status: "running" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          listAppOwnedChildThreadIds: () => Effect.succeed([]),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                command.type === "delegated_task.completion-delivery.dispose"
                  ? Effect.fail(new Error("simulated disposal failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
          stopDelegatedTasks: () => Effect.void,
          cancelDelegatedTask: ({ command, stopDescendants }) =>
            stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
              Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
            ),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-above-modes" })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.deepEqual(yield* Ref.get(dispatched), []);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  const cancelOverRaisedGrandchild = (child: {
    readonly deleted: boolean;
    readonly raisedDuringStop?: boolean;
  }) =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-grandchild-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-grandchild-child");
      const grandchildThreadId = ThreadId.make("thread:mcp-cancel-grandchild-grandchild");
      const taskId = NodeId.make("node:mcp-cancel-grandchild-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const stoppedBelow = yield* Ref.make(false);
      const subagentReads = yield* Ref.make<ReadonlyArray<ProjectionRecordFilter | undefined>>([]);
      const appOwnedTask = (
        id: string,
        threadId: ThreadId,
        childId: ThreadId,
        settled?: "settled",
      ) => ({
        id: NodeId.make(id),
        threadId,
        origin: "app_owned",
        childThreadId: childId,
        driver: "codex",
        model: "gpt-5.6-terra",
        status: settled === undefined ? "running" : "completed",
        result: settled === undefined ? null : "Done.",
        completionDelivery: { state: settled === undefined ? "pending" : "delivered" },
      });
      // Older tasks the parent and child dispatched and that have long settled.
      const settledThreadId = ThreadId.make("thread:mcp-cancel-grandchild-settled");
      const projections = new Map([
        [
          parentThreadId,
          {
            thread: {
              id: parentThreadId,
              runtimeMode: "approval-required",
              interactionMode: "default",
            },
            runs: [],
            contextTransfers: [],
            subagents: [
              appOwnedTask(
                "node:mcp-cancel-grandchild-old",
                parentThreadId,
                settledThreadId,
                "settled",
              ),
              appOwnedTask(taskId, parentThreadId, childThreadId),
            ],
          },
        ],
        [
          childThreadId,
          {
            thread: { id: childThreadId, title: "Child" },
            runs: [{ id: RunId.make("run:mcp-cancel-grandchild-child"), status: "running" }],
            contextTransfers: [],
            messages: [],
            subagents: [
              appOwnedTask(
                "node:mcp-cancel-grandchild-done",
                childThreadId,
                settledThreadId,
                "settled",
              ),
              appOwnedTask("node:mcp-cancel-grandchild-below", childThreadId, grandchildThreadId),
            ],
            providerThreads: [],
            providerTurns: [],
            runtimeRequests: [],
          },
        ],
        [
          settledThreadId,
          {
            thread: { id: settledThreadId },
            runs: [],
            contextTransfers: [],
            messages: [],
            subagents: [],
            providerThreads: [],
            runtimeRequests: [],
          },
        ],
        [
          grandchildThreadId,
          {
            thread: { id: grandchildThreadId },
            runs: [],
            contextTransfers: [],
            messages: [],
            subagents: [],
            providerThreads: [],
            providerTurns: [],
            runtimeRequests: [],
          },
        ],
      ]) as unknown as ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection>;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: (threadId, fields, filter) =>
            ((fields as ReadonlyArray<string>).includes("subagents")
              ? Ref.update(subagentReads, (reads) => [...reads, filter])
              : Effect.void
            ).pipe(Effect.as(projections.get(threadId)!)),
          listAppOwnedChildThreadIds: (threadId) =>
            Effect.succeed(
              projections
                .get(threadId)!
                .subagents.flatMap((task) =>
                  task.origin === "app_owned" && task.childThreadId !== null
                    ? [task.childThreadId]
                    : [],
                ),
            ),
          getThreadShell: (threadId) =>
            Effect.succeed(
              threadId === grandchildThreadId && child.raisedDuringStop !== true
                ? liveThreadShell(threadId)
                : threadId === childThreadId && child.deleted
                  ? null
                  : liveThreadShell(threadId, { runtimeMode: "approval-required" }),
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.as({} as never),
            ),
          cancelDelegatedTask: ({ command, stopDescendants }) =>
            stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
              Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
            ),
          stopDelegatedTasks: () =>
            Effect.gen(function* () {
              const limit = yield* DispatchModeLimit;
              if (child.raisedDuringStop === true && limit?.refused !== undefined) {
                const refusal: DispatchModeRefusal = {
                  threadId: grandchildThreadId,
                  mode: "runtime",
                  runtimeMode: "full-access",
                  interactionMode: "default",
                };
                yield* Ref.set(limit.refused, refusal);
                return yield* new OrchestratorThreadAboveModeLimitError({
                  commandId: CommandId.make("stop-grandchild"),
                  threadId: grandchildThreadId,
                  mode: "runtime",
                  runtimeMode: "full-access",
                  interactionMode: "default",
                });
              }
              yield* Ref.set(stoppedBelow, true);
            }),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-grandchild"),
        requestNamespace: "provider-session:mcp-cancel-grandchild",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-grandchild",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      return yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-grandchild-above-modes" })
          .pipe(Effect.flip);
        // No read decodes every task a thread has dispatched.
        for (const filter of yield* Ref.get(subagentReads)) {
          assert.isTrue(
            filter?.subagentIds !== undefined || filter?.omitSettledSubagents !== undefined,
          );
        }
        return {
          code: error.code,
          dispatched: yield* Ref.get(dispatched),
          stoppedBelow: yield* Ref.get(stoppedBelow),
        };
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    });

  it.effect("refuses to cancel a task when a task under it now runs above the parent's modes", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* cancelOverRaisedGrandchild({ deleted: false }), {
        code: "runtime_mode_escalation_denied",
        dispatched: [],
        stoppedBelow: false,
      });
    }),
  );

  it.effect("reports a task under the child that its user raises while it is being stopped", () =>
    Effect.gen(function* () {
      const outcome = yield* cancelOverRaisedGrandchild({ deleted: false, raisedDuringStop: true });
      assert.equal(outcome.code, "runtime_mode_escalation_denied");
      assert.isFalse(outcome.stoppedBelow);
    }),
  );

  it.effect("checks the tasks under a deleted child before cancelling it", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* cancelOverRaisedGrandchild({ deleted: true }), {
        code: "runtime_mode_escalation_denied",
        dispatched: [],
        stoppedBelow: false,
      });
    }),
  );
});

describe("OrchestratorMcpService.pageIncludesTerminalTaskResult", () => {
  const parentThreadId = ThreadId.make("thread:ack-parent");
  const childThreadId = ThreadId.make("thread:ack-child");
  const runId = RunId.make("run:ack-child");
  const delivered = {
    id: TurnItemId.make("turn-item:ack-delivered"),
    runId,
    ordinal: 0,
    type: "assistant_message" as const,
    messageId: MessageId.make("message:ack-delivered"),
    text: "The answer the parent received.",
  };
  const laterPlan = {
    id: TurnItemId.make("turn-item:ack-later-plan"),
    runId,
    ordinal: 1,
    type: "proposed_plan" as const,
    planId: PlanId.make("plan:ack-later"),
    markdown: "1. A plan the result would pick now.",
  };

  it.each([
    ["the item the transfer delivered", delivered, true],
    ["a later item the run's result would pick now", laterPlan, false],
  ] as const)("acknowledges a page that holds %s", (_, item, acknowledged) => {
    assert.equal(
      OrchestratorMcpService.pageIncludesTerminalTaskResult({
        parentThreadId,
        items: [
          {
            sourceThreadId: childThreadId,
            itemId: item.id,
            type: item.type,
            messageId: item.type === "assistant_message" ? item.messageId : null,
            text: item.type === "assistant_message" ? item.text : item.markdown,
            textTruncated: false,
          } as never,
        ],
        task: {
          id: NodeId.make("node:ack-task"),
          threadId: parentThreadId,
          childThreadId,
          origin: "app_owned",
          result: delivered.text,
        } as never,
        target: {
          thread: { id: childThreadId },
          runs: [{ id: runId, ordinal: 1, status: "completed" }],
          contextTransfers: [
            {
              type: "subagent_result",
              sourceThreadId: childThreadId,
              targetThreadId: parentThreadId,
              sourcePoint: { threadId: childThreadId, runId, turnItemId: delivered.id },
            },
          ],
          messages: [],
          turnItems: [delivered, laterPlan],
          providerTurns: [],
        } as never,
      }),
      acknowledged,
    );
  });
});

describe("OrchestratorMcpService provider resolution", () => {
  const parentThreadId = ThreadId.make("thread:mcp-providers-parent");
  const childThreadId = ThreadId.make("thread:mcp-providers-child");
  const parentRunId = RunId.make("run:mcp-providers-parent");
  const parentNodeId = NodeId.make("node:mcp-providers-root");
  const taskId = NodeId.make("node:mcp-providers-task");
  const projectId = ProjectId.make("project:mcp-providers");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const antigravityInstanceId = ProviderInstanceId.make("antigravity");

  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-providers"),
    requestNamespace: "provider-session:mcp-providers",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "provider-session:mcp-providers",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  const providerSnapshot = (input: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly model?: string;
    readonly modelCapabilities?: ServerProvider["models"][number]["capabilities"];
    readonly enabled?: boolean;
  }): ServerProvider => ({
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: input.enabled ?? true,
    installed: input.enabled !== false,
    version: input.enabled === false ? null : "test",
    status: input.enabled === false ? "disabled" : "ready",
    auth: { status: input.enabled === false ? "unknown" : "authenticated" },
    ...(input.enabled === false
      ? { message: "Provider is disabled in T3.CodeShip settings." }
      : {}),
    checkedAt: "2026-09-13T00:00:00.000Z",
    models:
      input.model === undefined
        ? []
        : [
            {
              slug: input.model,
              name: input.model,
              isCustom: false,
              capabilities: input.modelCapabilities ?? null,
            },
          ],
    slashCommands: [],
    skills: [],
  });

  const delegationCodexCapabilities = {
    optionDescriptors: [
      {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select",
        options: [
          { id: "high", label: "High" },
          { id: "max", label: "Max" },
        ],
      },
      {
        id: "serviceTier",
        label: "Service tier",
        type: "select",
        options: [{ id: "priority", label: "Priority" }],
      },
    ],
  } as const;

  const providerRegistryLayer = (providers: ReadonlyArray<ServerProvider>) =>
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(providers),
      refreshInstance: () => Effect.succeed(providers),
      refreshUsageIfStale: () => Effect.succeed(providers),
    });

  const adapterRegistryLayer = (instanceIds: ReadonlyArray<ProviderInstanceId>) =>
    Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        list: () => Effect.succeed(instanceIds),
        get: (instanceId) =>
          instanceIds.includes(instanceId)
            ? Effect.succeed({
                instanceId,
              } as unknown as ProviderAdapter.ProviderAdapterV2["Service"])
            : Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
              ),
      }),
    );

  const parentProjection = (
    subagents: ReadonlyArray<unknown>,
    modelSelection: {
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
      readonly quotaAwareAuto?: boolean;
    } = { instanceId: codexInstanceId, model: "gpt-5.4" },
  ): OrchestrationV2ThreadProjection =>
    ({
      thread: {
        id: parentThreadId,
        projectId,
        title: "MCP parent",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        worktreePath: null,
      },
      runs: [
        {
          id: parentRunId,
          threadId: parentThreadId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: codexInstanceId,
          modelSelection,
          activeAttemptId: null,
        },
      ],
      contextTransfers: [],
      subagents,
    }) as unknown as OrchestrationV2ThreadProjection;

  const childProjection = {
    thread: { id: childThreadId, title: "Child" },
    runs: [],
    contextTransfers: [],
    messages: [],
    subagents: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;

  it.effect.each([
    "parent completion",
    "parent completion after its caller settles",
    "parent completion after its caller is replaced",
    "nested child completion",
    "child run completion",
    "child question",
    "child approval",
    "Node fetch's 300 s idle timeout",
  ] as const)("a task wait still returns on %s", (wake) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const subscribed = yield* Deferred.make<void>();
      const observedBy = yield* Ref.make<ReadonlyArray<RunId | null>>([]);
      const nestedId = NodeId.make("node:mcp-wait-nested");
      const childRunId = RunId.make("run:mcp-wait-child");
      const childRootId = NodeId.make("node:mcp-wait-child-root");
      const parentCompletion = wake.startsWith("parent completion");
      const callerSettled = wake === "parent completion after its caller settles";
      const callerReplaced = wake === "parent completion after its caller is replaced";
      const eventThreadId = parentCompletion ? parentThreadId : childThreadId;
      const eventType =
        wake === "child run completion"
          ? "run.updated"
          : wake === "child question" || wake === "child approval"
            ? "runtime-request.updated"
            : "subagent.updated";
      const terminal = parentCompletion || wake.endsWith("completion");
      let ready = false;
      const task = () => ({
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        providerInstanceId: codexInstanceId,
        driver: "codex",
        childThreadId,
        model: "gpt-5.4",
        status: ready && terminal ? "completed" : "running",
        result: ready && parentCompletion ? "done" : null,
      });
      const parent = () => {
        const projection = parentProjection([task()]);
        if (!ready || !(callerSettled || callerReplaced)) return projection;
        const run = projection.runs[0]!;
        return {
          ...projection,
          runs: [
            { ...run, status: "completed" as const },
            ...(callerReplaced
              ? [{ ...run, id: RunId.make("run:mcp-wait-successor"), ordinal: 2 }]
              : []),
          ],
        };
      };
      const child = () =>
        ({
          ...childProjection,
          runs: [
            {
              id: childRunId,
              ordinal: 1,
              status:
                wake === "nested child completion" || (ready && terminal) ? "completed" : "running",
              startedAt: DateTime.makeUnsafe(0),
              completedAt: ready && terminal ? DateTime.makeUnsafe(1) : null,
            },
          ],
          subagents:
            wake === "nested child completion"
              ? [{ id: nestedId, status: ready ? "completed" : "running" }]
              : [],
          nodes: [{ id: childRootId, runId: childRunId }],
          runtimeRequests:
            ready && !terminal
              ? [
                  {
                    id: "request:mcp-wait-answer",
                    nodeId: childRootId,
                    kind: wake === "child question" ? "user_input" : "command",
                    status: "pending",
                    responseCapability: { type: "live" },
                    createdAt: DateTime.makeUnsafe(0),
                  },
                ]
              : [],
        }) as unknown as OrchestrationV2ThreadProjection;
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId) =>
            Effect.sync(() => (threadId === parentThreadId ? parent() : child())),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.threadId === eventThreadId && input.eventType === eventType
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          dispatch: (command) =>
            ("observedByRunId" in command
              ? Ref.update(observedBy, (ids) => [...ids, command.observedByRunId])
              : Effect.void
            ).pipe(
              Effect.as({
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task() } }],
              } as never),
            ),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait" })
          .pipe(Effect.forkChild);
        yield* Deferred.await(subscribed);
        if (wake === "Node fetch's 300 s idle timeout") {
          // Nothing is written during the wait, so undici drops the call at 300 s, before any handle.
          const beforeClientTimeout = yield* Fiber.join(waiting).pipe(
            Effect.timeoutOption(Duration.seconds(299)),
            Effect.forkChild,
          );
          yield* TestClock.adjust(Duration.seconds(299));
          const result = yield* Fiber.join(beforeClientTimeout);
          assert.isTrue(
            Option.isSome(result),
            "a wait without timeoutMs was still silent at 299 s, so a Node MCP client loses the taskId",
          );
          if (Option.isSome(result)) {
            assert.equal(result.value.taskId, taskId);
            assert.isTrue(result.value.waitTimedOut);
          }
          return;
        }
        ready = true;
        if (parentCompletion) {
          yield* Queue.offer(events, {
            sequence: 2,
            event: {
              type: "subagent.updated",
              threadId: parentThreadId,
              payload: { ...task(), id: nestedId },
            },
          } as unknown as OrchestrationV2StoredEvent);
        }
        yield* Queue.offer(events, {
          sequence: 3,
          event: {
            type: eventType,
            threadId: eventThreadId,
            payload: { id: parentCompletion ? taskId : nestedId },
          },
        } as unknown as OrchestrationV2StoredEvent);
        const result = yield* Fiber.join(waiting);
        assert.isFalse(result.waitTimedOut);
        if (terminal) {
          assert.equal(result.status, "completed");
          if (parentCompletion) {
            assert.equal(result.summary, "done");
            assert.deepEqual(
              yield* Ref.get(observedBy),
              callerSettled || callerReplaced ? [] : [parentRunId],
            );
          }
        } else {
          assert.equal(result.status, "running");
          if (wake === "child question") assert.isTrue(result.hasPendingQuestion);
          else {
            assert.deepEqual(result.pendingApproval, {
              requestId: "request:mcp-wait-answer",
              kind: "command",
              runId: childRunId,
            });
          }
        }
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect.each([
    { name: "project-disabled", disabled: true },
    { name: "account window", window: "5h" },
    { name: "unknown-reset refusal", refusal: true },
    { name: "known reset", window: "5h", reset: "2099-01-01T00:00:00.000Z" },
    { name: "model window", window: "seven_day_opus" },
    { name: "API key", apiKey: true, window: "5h" },
  ])("capabilities expose $name eligibility", (row) =>
    Effect.gen(function* () {
      const provider: ServerProvider = {
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("claudeAgent"),
          model: "claude-opus-5-5",
        }),
        models: ["claude-opus-5-5", "claude-sonnet-5-5"].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: null,
        })),
        ...("apiKey" in row ? { auth: { status: "authenticated" as const, type: "apiKey" } } : {}),
        ...("window" in row
          ? {
              usageLimits: {
                checkedAt: "2026-11-08T00:00:00Z",
                windows: [
                  {
                    id: row.window!,
                    kind: "weekly" as const,
                    label: "Usage",
                    usedPercent: 100,
                    ...("reset" in row ? { resetsAt: row.reset! } : {}),
                  },
                ],
              },
            }
          : {}),
      };
      const shared = Layer.mergeAll(
        providerRegistryLayer([provider]),
        ServerSettings.layerTest({
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [codexInstanceId]: { enabled: !("disabled" in row) } },
            },
          },
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getUsageLimitedProviderInstances: () =>
            Effect.succeed(
              new Map(
                "refusal" in row
                  ? [[codexInstanceId, [{ resetAt: null, refusedAt: "2026-11-08T00:00:00Z" }]]]
                  : [],
              ),
            ),
        }),
      );
      const dependencies = Layer.mergeAll(
        shared,
        AccountRouting.layer.pipe(
          Layer.provide(Layer.mergeAll(shared, Layer.mock(ProviderMcp.ProviderMcp)({}))),
        ),
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const result = yield* (yield* OrchestratorMcpService.OrchestratorMcpService).capabilities(
          scope,
        );
        const account = result.providers[0]!;
        const accountLimited =
          "refusal" in row || ("window" in row && row.window === "5h" && !("apiKey" in row));
        const canRun = !("disabled" in row);
        const constraints = "disabled" in row ? ["Disabled for this project."] : [];
        const until =
          "reset" in row ? row.reset : accountLimited ? "2026-11-08T05:00:00.000Z" : undefined;
        assert.equal(account.canRunChildTask, canRun);
        assert.equal(account.canRunCrossProviderChildTask, canRun);
        assert.deepEqual(account.constraints, constraints);
        assert.equal(account.usageLimited, accountLimited ? true : undefined);
        assert.equal(account.limitedUntil, until);
        assert.deepEqual(
          account.models.map((model) => ({
            id: model.id,
            limited: "usageLimited" in model ? model.usageLimited : undefined,
          })),
          [
            {
              id: "claude-opus-5-5",
              limited: "window" in row && row.window === "seven_day_opus" ? true : undefined,
            },
            { id: "claude-sonnet-5-5", limited: undefined },
          ],
        );
        const encoded = yield* encodeCapabilities(result);
        const older = yield* decodeShippedCapabilities(encoded);
        assert.equal(older.providers[0]!.canRunChildTask, canRun);
        assert.equal(older.providers[0]!.canRunCrossProviderChildTask, canRun);
        assert.deepEqual(older.providers[0]!.constraints, constraints);
        assert.equal(older.providers[0]!.limitedUntil, until);
        assert.notProperty(older.providers[0]!, "usageLimited");
        for (const model of older.providers[0]!.models) assert.notProperty(model, "usageLimited");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );
  it.effect("leaves a result undelivered when the caller goes away after its wait times out", () =>
    Effect.gen(function* () {
      const subscribed = yield* Deferred.make<void>();
      const upgrading = yield* Deferred.make<void>();
      const finishUpgrade = yield* Deferred.make<void>();
      const dispatched = yield* Ref.make<ReadonlyArray<{ readonly type: string }>>([]);
      let task: Record<string, unknown> = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        providerInstanceId: codexInstanceId,
        driver: "codex",
        childThreadId,
        model: "gpt-5.4",
        status: "running",
        result: null,
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId) =>
            Effect.sync(() =>
              threadId === parentThreadId ? parentProjection([task]) : childProjection,
            ),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () =>
            Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.never),
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                command.type === "delegated_task.wake-policy"
                  ? Deferred.succeed(upgrading, undefined).pipe(
                      Effect.andThen(Deferred.await(finishUpgrade)),
                    )
                  : Effect.void,
              ),
              Effect.as({
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
              } as never),
            ),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait", timeoutMs: 500 })
          .pipe(Effect.forkChild);
        yield* Deferred.await(subscribed);
        yield* TestClock.adjust(Duration.millis(500));
        yield* Deferred.await(upgrading);
        yield* Effect.sync(() => waiting.interruptUnsafe());
        task = { ...task, status: "completed", result: "Reviewed." };
        yield* Deferred.succeed(finishUpgrade, undefined);
        yield* Fiber.await(waiting);
        assert.notInclude(
          (yield* Ref.get(dispatched)).map((command) => command.type),
          "delegated_task.completion-delivery.acknowledge",
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  // Command receipts dedupe by commandId, so a later run reusing the identity gets no card.
  it.effect("opens a new secret card when a later run reuses a clientRequestId", () =>
    Effect.gen(function* () {
      const runId = yield* Ref.make(parentRunId);
      const pending = yield* Queue.unbounded<{
        readonly commandId: CommandId;
        readonly turnItemId: string;
      }>();
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: () =>
            Ref.get(runId).pipe(
              Effect.map((id) => {
                const projection = parentProjection([]);
                return {
                  ...projection,
                  runs: projection.runs.map((run) => ({ ...run, id })),
                  turnItems: [],
                };
              }),
            ),
          dispatch: (command) => {
            if (command.type !== "secret_request.record") return Effect.die("Unexpected command");
            return (
              command.secretStatus === "pending"
                ? Queue.offer(pending, {
                    commandId: command.commandId,
                    turnItemId: command.turnItemId,
                  })
                : Effect.void
            ).pipe(Effect.as({} as never));
          },
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([]),
        adapterRegistryLayer([]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const ask = Effect.gen(function* () {
          const call = yield* service
            .requestSecret(scope, {
              label: "Router API key",
              reason: "Reads the firewall rules.",
              clientRequestId: "router-key",
              timeoutMs: 1_000,
            })
            .pipe(Effect.forkChild);
          const card = yield* Queue.take(pending);
          yield* TestClock.adjust(Duration.seconds(1));
          assert.include(yield* Fiber.join(call), { status: "timed_out" });
          return card;
        });

        const first = yield* ask;
        assert.deepEqual(yield* ask, first);
        yield* Ref.set(runId, RunId.make("run:mcp-providers-parent-later"));
        const later = yield* ask;
        assert.notEqual(later.commandId, first.commandId);
        assert.notEqual(later.turnItemId, first.turnItemId);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect(
    "advertises orchestration capability from registered adapters rather than a driver allowlist",
    () =>
      Effect.gen(function* () {
        const disabledAntigravityInstanceId = ProviderInstanceId.make("antigravity-alt");
        const disabledWithoutAdapterInstanceId = ProviderInstanceId.make("codex-without-adapter");
        const projectDisabledInstanceId = ProviderInstanceId.make("codex-project-off");
        const forkOnlyInstanceId = ProviderInstanceId.make("forkOnly");
        const forkShadow = yield* buildUnavailableProviderSnapshot({
          driverKind: "forkOnly",
          instanceId: forkOnlyInstanceId,
          reason: "Driver 'forkOnly' is not registered in this build.",
          checkedAt: "2026-09-13T00:00:00.000Z",
        });
        let providers: ReadonlyArray<ServerProvider> = [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("pi"),
            driver: ProviderDriverKind.make("pi"),
            model: "pi-model",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("acpRegistry"),
            driver: ProviderDriverKind.make("acpRegistry"),
            model: "acp-model",
          }),
          providerSnapshot({
            instanceId: antigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
          }),
          providerSnapshot({
            instanceId: disabledAntigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
            enabled: false,
          }),
          providerSnapshot({
            instanceId: disabledWithoutAdapterInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
            enabled: false,
          }),
          providerSnapshot({
            instanceId: projectDisabledInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          forkShadow,
        ];
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          ServerSettings.layerTest({
            providerInstances: Object.fromEntries(
              providers.map((provider) => [
                provider.instanceId,
                { driver: provider.driver, enabled: provider.enabled },
              ]),
            ),
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: { [projectDisabledInstanceId]: { enabled: false } },
              },
            },
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => providers),
            refreshUsageIfStale: () => Effect.sync(() => providers),
          }),
          adapterRegistryLayer([
            codexInstanceId,
            projectDisabledInstanceId,
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("pi"),
            ProviderInstanceId.make("acpRegistry"),
            antigravityInstanceId,
            disabledAntigravityInstanceId,
          ]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          AccountRouting.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ProviderMcp.ProviderMcp)({}),
                ServerSettings.layerTest({
                  providerInstances: Object.fromEntries(
                    providers.map((provider) => [
                      provider.instanceId,
                      { driver: provider.driver, enabled: provider.enabled },
                    ]),
                  ),
                }),
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
                }),
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: Effect.succeed(
                    providers.map((provider) =>
                      provider.instanceId === codexInstanceId
                        ? {
                            ...provider,
                            usageLimits: {
                              checkedAt: "2026-11-08T00:00:00Z",
                              windows: [
                                {
                                  id: "5h",
                                  kind: "session" as const,
                                  label: "Session",
                                  usedPercent: 100,
                                },
                              ],
                            },
                          }
                        : provider,
                    ),
                  ),
                }),
              ),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const capabilities = yield* service.capabilities(scope);
          const byId = new Map(
            capabilities.providers.map((provider) => [provider.providerInstanceId, provider]),
          );
          assert.deepEqual(
            capabilities.providers.flatMap((provider) =>
              provider.usageLimited === true
                ? [[provider.providerInstanceId, provider.limitedUntil]]
                : [],
            ),
            [[codexInstanceId, "2026-11-08T05:00:00.000Z"]],
          );
          const encoded = yield* encodeCapabilities(capabilities);
          assert.isTrue(
            encoded.providers.find((provider) => provider.providerInstanceId === codexInstanceId)
              ?.usageLimited,
          );
          assert.equal(
            encoded.providers.find((provider) => provider.providerInstanceId === codexInstanceId)
              ?.limitedUntil,
            "2026-11-08T05:00:00.000Z",
          );
          const decodedByOlderMachine = yield* decodeShippedCapabilities(encoded);
          assert.notProperty(
            decodedByOlderMachine.providers.find(
              (provider) => provider.providerInstanceId === codexInstanceId,
            ),
            "usageLimited",
          );
          for (const provider of providers) {
            assert.deepEqual(
              byId.get(provider.instanceId)?.models.map((model) => model.id),
              provider.models.map((model) => model.slug),
            );
          }

          providers = providers.map((provider) => ({
            ...provider,
            models: [
              ...provider.models,
              {
                slug: `${provider.driver}/custom-model-after-refresh`,
                name: "Custom model",
                isCustom: true,
                capabilities: null,
              },
            ],
          }));
          const refreshed = yield* service.capabilities(scope);
          for (const provider of providers) {
            assert.deepEqual(
              refreshed.providers
                .find((entry) => entry.providerInstanceId === provider.instanceId)
                ?.models.map((model) => model.id),
              provider.models.map((model) => model.slug),
            );
          }

          for (const instanceId of [
            codexInstanceId,
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("pi"),
            ProviderInstanceId.make("acpRegistry"),
            antigravityInstanceId,
          ]) {
            const entry = byId.get(instanceId);
            assert.isDefined(entry);
            assert.isTrue(entry!.canRunChildTask);
            assert.isTrue(entry!.canRunCrossProviderChildTask);
            assert.deepEqual(entry!.constraints, []);
          }

          const disabled = byId.get(disabledAntigravityInstanceId);
          assert.isDefined(disabled);
          assert.isFalse(disabled!.canRunChildTask);
          assert.isFalse(disabled!.canRunCrossProviderChildTask);
          assert.deepEqual(disabled!.constraints, ["Provider instance is disabled."]);

          const projectDisabled = byId.get(projectDisabledInstanceId);
          assert.isDefined(projectDisabled);
          assert.isFalse(projectDisabled!.canRunChildTask);
          assert.deepEqual(projectDisabled!.constraints, ["Disabled for this project."]);

          const disabledWithoutAdapter = byId.get(disabledWithoutAdapterInstanceId);
          assert.isDefined(disabledWithoutAdapter);
          assert.isFalse(disabledWithoutAdapter!.canRunChildTask);
          assert.isFalse(disabledWithoutAdapter!.canRunCrossProviderChildTask);
          assert.deepEqual(disabledWithoutAdapter!.constraints, [
            "No V2 provider adapter is registered.",
            "Provider instance is disabled.",
          ]);

          const fork = byId.get(forkOnlyInstanceId);
          assert.isDefined(fork);
          assert.isFalse(fork!.canRunChildTask);
          assert.isFalse(fork!.canRunCrossProviderChildTask);
          assert.deepEqual(fork!.constraints, [
            "No V2 provider adapter is registered.",
            "Driver 'forkOnly' is not registered in this build.",
          ]);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  describe("listed models", () => {
    const opencodeInstanceId = ProviderInstanceId.make("opencode");
    const model = (slug: string, extra: Partial<ServerProvider["models"][number]> = {}) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
      ...extra,
    });
    const opencodeSlugs = Array.from(
      { length: 12 },
      (_, index) => `oc/m${String(index + 1).padStart(2, "0")}`,
    );
    const catalog: ReadonlyArray<ServerProvider> = [
      {
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
        }),
        displayName: "Codex",
        models: [
          model("gpt-6", {
            name: "Sol",
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Reasoning",
                  description: "How hard the model thinks.",
                  type: "select",
                  options: [
                    { id: "low", label: "Low", description: "Fast." },
                    { id: "high", label: "High", isDefault: true },
                  ],
                  promptInjectedValues: ["high"],
                },
                { id: "fastMode", label: "Fast", type: "boolean" },
                {
                  id: "agent",
                  label: "Agent",
                  type: "select",
                  options: [{ id: "build", label: "Build" }],
                  currentValue: "build",
                },
              ],
            },
          }),
          model("gpt-5", { name: "Code Legacy", isLegacy: true }),
          model("gpt-4", { isLegacy: true }),
          model("gpt-3", { name: "GPT-3", isLegacy: true }),
          model("my-alpha", { isCustom: true }),
        ],
      },
      {
        ...providerSnapshot({
          instanceId: opencodeInstanceId,
          driver: ProviderDriverKind.make("opencode"),
        }),
        models: [
          ...opencodeSlugs.map((slug) => model(slug, { isLegacy: slug === "oc/m03" })),
          model("oc-custom", { isCustom: true }),
        ],
      },
    ];

    const capabilitiesWith = (
      search?: string,
      providers: ReadonlyArray<ServerProvider> = catalog,
    ) =>
      Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.capabilities(scope, search === undefined ? {} : { search });
      }).pipe(
        Effect.provide(
          layerOrchestratorService.pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  getThreadEventSequence: () => Effect.succeed(0),
                  getThreadRecords: () =>
                    Effect.succeed(
                      parentProjection([], { instanceId: codexInstanceId, model: "gpt-3" }),
                    ),
                }),
                ServerSettings.layerTest({
                  favorites: [
                    { provider: codexInstanceId, model: "gpt-4" },
                    { provider: opencodeInstanceId, model: "oc/m10" },
                  ],
                  providerModelPreferences: {
                    [opencodeInstanceId]: { hiddenModels: ["oc/m02"], modelOrder: ["oc/m12"] },
                  },
                }),
                providerRegistryLayer(providers),
                adapterRegistryLayer(providers.map((provider) => provider.instanceId)),
                Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
                Layer.mock(SecretRequests.SecretRequests)({}),
                Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                Layer.mock(CommandRunner.CommandRunner)({}),
                Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
              ),
            ),
          ),
        ),
      );

    const listing = (capabilities: OrchestratorMcpCapabilitiesResult) =>
      capabilities.providers.map((provider) => ({
        id: provider.providerInstanceId,
        models: provider.models.map((entry) => entry.id),
        omitted: provider.omittedModels ?? 0,
      }));

    it.effect(
      "skips legacy models, lists the first 8 of large catalogs, and keeps pinned models",
      () =>
        Effect.gen(function* () {
          assert.deepEqual(listing(yield* capabilitiesWith()), [
            // gpt-4 is a favorite and gpt-3 is the caller's model; legacy gpt-5 is left out.
            { id: codexInstanceId, models: ["gpt-6", "gpt-4", "gpt-3", "my-alpha"], omitted: 1 },
            {
              id: opencodeInstanceId,
              models: [
                "oc/m12",
                "oc/m01",
                "oc/m04",
                "oc/m05",
                "oc/m06",
                "oc/m07",
                "oc/m08",
                "oc/m09",
                "oc/m10",
                "oc-custom",
              ],
              omitted: 2,
            },
          ]);
        }),
    );

    it.effect("search matches every word and caps each provider's matches", () =>
      Effect.gen(function* () {
        assert.deepEqual(listing(yield* capabilitiesWith("GPT 5")), [
          { id: codexInstanceId, models: ["gpt-5"], omitted: 0 },
          { id: opencodeInstanceId, models: [], omitted: 0 },
        ]);
        const opencode = listing(yield* capabilitiesWith("oc/m"))[1];
        assert.deepEqual(opencode, {
          id: opencodeInstanceId,
          models: ["oc/m12", "oc/m01", "oc/m03", "oc/m04", "oc/m05", "oc/m06", "oc/m07", "oc/m08"],
          omitted: 3,
        });
        // A word naming the provider matches all its models, so legacy ones stay out.
        assert.deepEqual(listing(yield* capabilitiesWith("Codex")), [
          { id: codexInstanceId, models: ["gpt-6", "gpt-4", "gpt-3", "my-alpha"], omitted: 1 },
          { id: opencodeInstanceId, models: [], omitted: 0 },
        ]);
        assert.deepEqual(listing(yield* capabilitiesWith(" ")), listing(yield* capabilitiesWith()));
        for (const search of ["code", "codex code", "  CODE  "]) {
          assert.deepEqual(listing(yield* capabilitiesWith(search))[0], {
            id: codexInstanceId,
            models: ["gpt-5"],
            omitted: 0,
          });
        }
        assert.deepEqual(
          listing(yield* capabilitiesWith("open"))[1],
          listing(yield* capabilitiesWith())[1],
        );
        assert.deepEqual(listing(yield* capabilitiesWith("codex gpt 5"))[0], {
          id: codexInstanceId,
          models: ["gpt-5"],
          omitted: 0,
        });
      }),
    );

    it.effect("echoes a search that narrowed the listing, provider names included", () =>
      Effect.gen(function* () {
        assert.strictEqual((yield* capabilitiesWith("GPT 5")).search, "GPT 5");
        assert.strictEqual((yield* capabilitiesWith("Codex")).search, "Codex");
        assert.notProperty(yield* capabilitiesWith(), "search");
        assert.notProperty(yield* capabilitiesWith(" "), "search");
      }),
    );

    it.effect("names the reasoning option of Antigravity and Pi models", () =>
      Effect.gen(function* () {
        const antigravityInstanceId = ProviderInstanceId.make("antigravity_main");
        const piInstanceId = ProviderInstanceId.make("pi");
        const antigravityDescriptors = acpProviderOptionDescriptors({
          configOptions: [
            {
              id: "thought_level",
              name: "Thinking",
              category: "thought_level",
              type: "select",
              currentValue: "high",
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            },
          ],
          modeState: undefined,
        });
        const piCapabilities = piModelCapabilities({ reasoning: true }, "medium");
        const result = yield* capabilitiesWith(undefined, [
          {
            ...providerSnapshot({
              instanceId: antigravityInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
            }),
            models: [
              model("gemini-4-neon", {
                capabilities: { optionDescriptors: antigravityDescriptors },
              }),
            ],
          },
          {
            ...providerSnapshot({
              instanceId: piInstanceId,
              driver: ProviderDriverKind.make("pi"),
            }),
            models: [model("pi/frontier", { capabilities: piCapabilities })],
          },
        ]);
        assert.deepEqual(
          result.providers.map((provider) => provider.models[0]?.options),
          [
            [{ id: "thought_level", values: ["low", "high"], default: "high", role: "reasoning" }],
            [
              {
                id: "thinking",
                values: ["off", "minimal", "low", "medium", "high"],
                default: "medium",
                role: "reasoning",
              },
            ],
          ],
        );
      }),
    );

    it("marks every built-in select with effort levels as the reasoning option", () => {
      const effortLevels = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);
      const builtIn = [
        ...Object.entries(BUNDLED_MODEL_MANIFEST.providers ?? {}).flatMap(([driver, catalog]) =>
          Object.entries(catalog.profiles).flatMap(([profile, entry]) =>
            (entry.capabilities?.optionDescriptors ?? []).map((descriptor) => ({
              source: `${driver}/${profile}`,
              descriptor,
            })),
          ),
        ),
        ...piModelCapabilities(
          { reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: "max" } },
          "medium",
        ).optionDescriptors!.map((descriptor) => ({ source: "pi", descriptor })),
        ...acpProviderOptionDescriptors({
          configOptions: [
            {
              id: "depth",
              name: "Depth",
              category: "thinking",
              type: "select",
              currentValue: "high",
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            },
          ],
          modeState: undefined,
        }).map((descriptor) => ({ source: "acp", descriptor })),
      ];
      const unmarked = builtIn
        .filter(
          ({ descriptor }) =>
            descriptor.type === "select" &&
            descriptor.options.filter((choice) => effortLevels.has(choice.id)).length >= 2,
        )
        .filter(({ descriptor }) => !isReasoningEffortOption(descriptor))
        .map(({ source, descriptor }) => `${source}:${descriptor.id}`);
      assert.isAbove(builtIn.length, 0);
      assert.deepEqual(unmarked, []);
    });

    it.effect("describes models by id, distinct label, and option values", () =>
      Effect.gen(function* () {
        const codex = (yield* capabilitiesWith()).providers[0];
        assert.deepEqual(codex?.models.slice(0, 4), [
          {
            id: "gpt-6",
            label: "Sol",
            options: [
              { id: "effort", values: ["low", "high"], default: "high", role: "reasoning" },
              { id: "fastMode", values: [false, true] },
              { id: "agent", values: ["build"], default: "build" },
            ],
          },
          { id: "gpt-4" },
          { id: "gpt-3" },
          { id: "my-alpha" },
        ]);
      }),
    );

    it.effect("lists the full current catalog for Antigravity without capping at 8", () =>
      Effect.gen(function* () {
        const antigravityInstanceId = ProviderInstanceId.make("antigravity_main");
        const currentSlugs = [
          "gemini-4-neon",
          "gemini-4-hydrogen",
          "gemini-4-carbon",
          "gemini-4-argon",
          "gemini-3.8-flash",
          "claude-opus-5-5",
          "claude-sonnet-5-5",
          "gpt-oss-120b-medium",
          "gemini-3.5-pro",
        ];
        const antigravityProvider: ServerProvider = {
          ...providerSnapshot({
            instanceId: antigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
          }),
          models: [
            ...currentSlugs.map((slug) => model(slug)),
            model("gemini-2.5-legacy", { isLegacy: true }),
          ],
        };
        const result = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.capabilities(scope, {});
        }).pipe(
          Effect.provide(
            layerOrchestratorService.pipe(
              Layer.provide(
                Layer.mergeAll(
                  NodeServices.layer,
                  Layer.mock(ThreadManagementService.ThreadManagementService)({
                    getThreadEventSequence: () => Effect.succeed(0),
                    getThreadRecords: () =>
                      Effect.succeed(
                        parentProjection([], { instanceId: codexInstanceId, model: "gpt-3" }),
                      ),
                  }),
                  ServerSettings.layerTest({}),
                  providerRegistryLayer([antigravityProvider]),
                  adapterRegistryLayer([antigravityInstanceId]),
                  Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
                  Layer.mock(SecretRequests.SecretRequests)({}),
                  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                  Layer.mock(CommandRunner.CommandRunner)({}),
                  Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
                ),
              ),
            ),
          ),
        );
        assert.deepEqual(listing(result), [
          {
            id: antigravityInstanceId,
            models: currentSlugs,
            omitted: 1,
          },
        ]);
      }),
    );
  });

  it.effect("capabilities refresh only stale runnable meters through the usage reader", () =>
    Effect.gen(function* () {
      const now = "2026-11-13T00:20:00.000Z";
      const before = "2026-11-13T00:00:00.000Z";
      yield* TestClock.setTime(Date.parse(now));
      const instance = (id: string, checkedAt = before): ServerProvider => ({
        ...providerSnapshot({
          instanceId: ProviderInstanceId.make(id),
          driver: ProviderDriverKind.make("custom"),
          model: "standard",
        }),
        checkedAt,
        usageLimits: {
          checkedAt,
          windows: [{ id: "quota", kind: "weekly", label: "Weekly", usedPercent: 20 }],
        },
      });
      const stale = instance("stale");
      const blocked = instance("project-disabled");
      const noAdapter = instance("no-adapter");
      const fresh = instance("fresh", now);
      const unsupported: ServerProvider = {
        ...instance("unsupported"),
        usageLimits: { checkedAt: before, windows: [], unavailable: { reason: "unsupported" } },
      };
      let providers = [stale, blocked, noAdapter, fresh, unsupported];
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest({
          providerInstances: Object.fromEntries(
            providers.map(({ instanceId, driver }) => [instanceId, { driver, enabled: true }]),
          ),
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [blocked.instanceId]: { enabled: false } } },
          },
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.sync(() => providers),
          refreshUsageIfStale: ({ instanceIds, staleObservations }) =>
            Effect.sync(() => {
              assert.deepEqual(instanceIds, [stale.instanceId]);
              assert.deepEqual(staleObservations(instance("stale", now)), []);
              assert.deepEqual(staleObservations(stale), ["account", "window:quota"]);
              providers = [instance("stale", now), blocked, noAdapter, fresh, unsupported];
              return providers;
            }),
        }),
        adapterRegistryLayer([
          stale.instanceId,
          blocked.instanceId,
          fresh.instanceId,
          unsupported.instanceId,
        ]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const result = yield* Effect.flatMap(
        OrchestratorMcpService.OrchestratorMcpService,
        (service) => service.capabilities(scope, { usage: true }),
      ).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      assert.equal(
        result.providers.find((provider) => provider.providerInstanceId === stale.instanceId)?.usage
          ?.measuredAt,
        now,
      );
    }),
  );

  it.effect(
    "capabilities without usage: true refreshes stale weekly meters and marks exhausted accounts before any refused run (AB#10467)",
    () =>
      Effect.gen(function* () {
        const now = "2026-12-06T12:20:00.000Z";
        const staleAt = "2026-12-06T12:00:00.000Z";
        const resetsAt = "2026-12-07T04:00:00.000Z";
        yield* TestClock.setTime(Date.parse(now));
        const exhaustedId = ProviderInstanceId.make("claudeAgent_school");
        const controlId = ProviderInstanceId.make("claudeAgent_control");
        const claudeModels = ["claude-fable-5-2", "claude-opus-5-5"].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: null,
        }));
        const makeClaude = (
          instanceId: ProviderInstanceId,
          checkedAt: string,
          usedPercent: number,
        ): ServerProvider => ({
          ...providerSnapshot({
            instanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-opus-5-5",
          }),
          checkedAt,
          models: claudeModels,
          usageLimits: {
            checkedAt,
            windows: [
              {
                id: "seven_day",
                kind: "weekly",
                label: "Weekly",
                usedPercent,
                resetsAt,
                windowDurationMins: 10_080,
                observedAt: checkedAt,
              },
            ],
          },
        });
        let providers = [makeClaude(exhaustedId, staleAt, 90), makeClaude(controlId, staleAt, 85)];
        const shared = Layer.mergeAll(
          ServerSettings.layerTest({
            providerInstances: {
              [exhaustedId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
              [controlId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
            },
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => providers),
            refreshUsageIfStale: ({ instanceIds, waitMs }) =>
              Effect.sync(() => {
                assert.deepEqual(instanceIds, [exhaustedId, controlId]);
                assert.equal(waitMs, 5_000);
                providers = [makeClaude(exhaustedId, now, 100), makeClaude(controlId, now, 90)];
                return providers;
              }),
          }),
        );
        const dependencies = Layer.mergeAll(
          shared,
          AccountRouting.layer.pipe(
            Layer.provide(Layer.mergeAll(shared, Layer.mock(ProviderMcp.ProviderMcp)({}))),
          ),
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          adapterRegistryLayer([exhaustedId, controlId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const result = yield* Effect.flatMap(
          OrchestratorMcpService.OrchestratorMcpService,
          (service) => service.capabilities(scope),
        ).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
        const exhausted = result.providers.find((p) => p.providerInstanceId === exhaustedId)!;
        const control = result.providers.find((p) => p.providerInstanceId === controlId)!;
        assert.equal(exhausted.usageLimited, true);
        assert.equal(exhausted.limitedUntil, resetsAt);
        assert.equal(control.usageLimited, undefined);
        assert.equal(control.limitedUntil, undefined);
      }),
  );

  it.effect(
    "capabilities keeps an account usageLimited when a weekly denial is followed by an older ready reading (AB#10466)",
    () =>
      Effect.gen(function* () {
        const olderReadAt = "2026-12-06T12:00:00.000Z";
        const refusedAt = "2026-12-06T12:02:00.000Z";
        const now = "2026-12-06T12:05:00.000Z";
        const resetsAt = "2026-12-07T04:00:00.000Z";
        yield* TestClock.setTime(Date.parse(now));
        const claudeId = ProviderInstanceId.make("claudeAgent_school");
        const provider: ServerProvider = {
          ...providerSnapshot({
            instanceId: claudeId,
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-opus-5-5",
          }),
          checkedAt: olderReadAt,
          models: [
            {
              slug: "claude-opus-5-5",
              name: "claude-opus-5-5",
              isCustom: false,
              capabilities: null,
            },
          ],
          usageLimits: {
            checkedAt: olderReadAt,
            windows: [
              {
                id: "seven_day",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 90,
                resetsAt,
                windowDurationMins: 10_080,
                observedAt: olderReadAt,
              },
            ],
          },
        };
        const shared = Layer.mergeAll(
          ServerSettings.layerTest({
            providerInstances: {
              [claudeId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
            },
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getUsageLimitedProviderInstances: () =>
              Effect.succeed(new Map([[claudeId, [{ refusedAt, resetAt: resetsAt }]]])),
          }),
          providerRegistryLayer([provider]),
        );
        const dependencies = Layer.mergeAll(
          shared,
          AccountRouting.layer.pipe(
            Layer.provide(Layer.mergeAll(shared, Layer.mock(ProviderMcp.ProviderMcp)({}))),
          ),
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          adapterRegistryLayer([claudeId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const result = yield* Effect.flatMap(
          OrchestratorMcpService.OrchestratorMcpService,
          (service) => service.capabilities(scope),
        ).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
        const account = result.providers[0]!;
        assert.equal(account.usageLimited, true);
        assert.equal(account.limitedUntil, resetsAt);
      }),
  );

  it.effect(
    "capabilities marks an Antigravity account usageLimited with usageAllowed=false when all pools are exhausted without a prior refusal (AB#10467)",
    () =>
      Effect.gen(function* () {
        const now = "2026-12-06T12:05:00.000Z";
        const checkedAt = "2026-12-06T12:00:00.000Z";
        const earlierReset = "2026-12-07T04:00:00.000Z";
        const laterReset = "2026-12-08T04:00:00.000Z";
        yield* TestClock.setTime(Date.parse(now));
        const agId = ProviderInstanceId.make("antigravity_exhausted");
        const accountKey = "a".repeat(64);
        const provider: ServerProvider = {
          ...providerSnapshot({
            instanceId: agId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "gemini-4-neon",
          }),
          checkedAt,
          models: ["gemini-4-neon", "claude-opus-5-5"].map((slug) => ({
            slug,
            name: slug,
            isCustom: false,
            capabilities: null,
          })),
          usageLimits: {
            checkedAt,
            source: "antigravity-acp",
            accountKey,
            windows: [
              {
                id: "gemini-weekly",
                kind: "weekly",
                scope: "gemini-default",
                label: "Gemini · Weekly",
                usedPercent: 100,
                resetsAt: laterReset,
                windowDurationMins: 10_080,
                observedAt: checkedAt,
              },
              {
                id: "3p-weekly",
                kind: "weekly",
                scope: "third-party",
                label: "Claude & GPT · Weekly",
                usedPercent: 100,
                resetsAt: earlierReset,
                windowDurationMins: 10_080,
                observedAt: checkedAt,
              },
            ],
          },
        };
        const shared = Layer.mergeAll(
          ServerSettings.layerTest({
            providerInstances: {
              [agId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
            },
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
          }),
          providerRegistryLayer([provider]),
        );
        const dependencies = Layer.mergeAll(
          shared,
          AccountRouting.layer.pipe(
            Layer.provide(Layer.mergeAll(shared, Layer.mock(ProviderMcp.ProviderMcp)({}))),
          ),
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          adapterRegistryLayer([agId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const result = yield* Effect.flatMap(
          OrchestratorMcpService.OrchestratorMcpService,
          (service) => service.capabilities(scope, { usage: true }),
        ).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
        const account = result.providers[0]!;
        assert.equal(account.usageLimited, true);
        assert.equal(account.limitedUntil, earlierReset);
        assert.equal(account.usage?.accountKey, accountKey);
        assert.equal(account.usage?.usageAllowed, false);
      }),
  );

  it.effect.each([
    {
      name: "outside the re-check window",
      checkedAt: "2026-11-13T00:00:00.000Z",
      checkedMeanwhile: false,
      expected: { usable: true, refreshes: 1 },
    },
    {
      name: "inside the re-check window",
      checkedAt: "2026-11-13T00:00:50.000Z",
      checkedMeanwhile: false,
      expected: { usable: false, refreshes: 0 },
    },
    {
      name: "once when a concurrent caller checked it first",
      checkedAt: "2026-11-13T00:00:00.000Z",
      checkedMeanwhile: true,
      expected: { usable: true, refreshes: 0 },
    },
  ])("capabilities re-check a provider last seen not installed $name", (row) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-13T00:01:00.000Z"));
      let installed = false;
      let reads = 0;
      let refreshes = 0;
      const snapshot = (): ServerProvider => ({
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          model: "gpt-5.4",
        }),
        ...(installed ? {} : { installed: false, status: "error" as const }),
        checkedAt: installed ? "2026-11-13T00:01:00.000Z" : row.checkedAt,
      });
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.sync(() => {
            reads += 1;
            // Another caller's check finishes between this caller's first read and its own check.
            if (row.checkedMeanwhile && reads > 1) installed = true;
            return [snapshot()];
          }),
          refreshInstance: () =>
            Effect.sync(() => {
              refreshes += 1;
              installed = true;
              return [snapshot()];
            }),
        }),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      const result = yield* Effect.flatMap(
        OrchestratorMcpService.OrchestratorMcpService,
        (service) => service.capabilities(scope),
      ).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      assert.deepEqual({ usable: result.providers[0]!.canRunChildTask, refreshes }, row.expected);
    }),
  );

  it.effect.each(["already advertised", "newly advertised", "still unavailable"] as const)(
    "rechecks a delegated model that is %s",
    (availability) =>
      Effect.gen(function* () {
        const museInstanceId = ProviderInstanceId.make("muse");
        const model = "muse-wonder-1.0";
        const provider = (advertisedModel: string) =>
          providerSnapshot({
            instanceId: museInstanceId,
            driver: ProviderDriverKind.make("muse"),
            model: advertisedModel,
          });
        const commands: Array<unknown> = [];
        const refreshedInstances: Array<ProviderInstanceId> = [];
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: museInstanceId,
          model,
          status: "running",
          result: null,
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [])
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            // A refresh replaces the registry's snapshot, which later reads return.
            getProviders: Effect.sync(() => [
              provider(
                availability === "already advertised" ||
                  (availability === "newly advertised" && refreshedInstances.length > 0)
                  ? model
                  : "muse-spark-1.3",
              ),
            ]),
            refreshInstance: (instanceId) =>
              Effect.sync(() => {
                refreshedInstances.push(instanceId);
                return [provider(availability === "still unavailable" ? "muse-spark-1.3" : model)];
              }),
          }),
          adapterRegistryLayer([museInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const delegation = service.delegateTask(scope, {
            task: "Review the change.",
            target: { providerInstanceId: museInstanceId, model },
            mode: "async",
            clientRequestId: availability,
          });
          if (availability === "still unavailable") {
            const error = yield* delegation.pipe(Effect.flip);
            assert.equal(error.code, "model_unavailable");
            assert.deepEqual(commands, []);
          } else {
            const result = yield* delegation;
            assert.equal(result.model, model);
            assert.equal(commands.length, 1);
            assert.deepEqual((commands[0] as { modelSelection: unknown }).modelSelection, {
              instanceId: museInstanceId,
              model,
            });
          }
          assert.deepEqual(
            refreshedInstances,
            availability === "already advertised" ? [] : [museInstanceId],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );
  it.effect(
    "a re-check that outlasts one wait piece finishes on its own while the request is answered",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-13T00:01:00.000Z"));
        let installed = false;
        let refreshes = 0;
        const snapshot = (): ServerProvider => ({
          ...providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          ...(installed ? {} : { installed: false, status: "error" as const }),
          checkedAt: installed ? "2026-11-13T00:02:20.000Z" : "2026-11-13T00:00:00.000Z",
        });
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => [snapshot()]),
            // A probe slower than a linked machine's request may stay silent.
            refreshInstance: () =>
              Effect.sleep("80 seconds").pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    refreshes += 1;
                    installed = true;
                    return [snapshot()];
                  }),
                ),
              ),
          }),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const answered = <A, E>(fiber: Fiber.Fiber<A, E>) =>
            TestClock.withLive(Fiber.join(fiber).pipe(Effect.timeout("10 seconds")));

          const reading = yield* service.capabilities(scope).pipe(Effect.forkChild);
          const delegating = yield* service
            .delegateTask(scope, {
              task: "Summarize the diff.",
              target: { providerInstanceId: codexInstanceId },
              mode: "async",
              clientRequestId: "delegate-while-checking",
            })
            .pipe(Effect.flip, Effect.forkChild);
          yield* TestClock.adjust("50 seconds");
          const read = yield* answered(reading);
          assert.isFalse(read.providers[0]!.canRunChildTask);
          assert.include(
            read.providers[0]!.constraints,
            "A new check of this provider is still running; ask again for its result.",
          );
          const refused = yield* answered(delegating);
          assert.equal(refused.code, "provider_unavailable");
          assert.isTrue(refused.message.endsWith("ask again for its result."), refused.message);

          yield* TestClock.adjust("30 seconds");
          const again = yield* service.capabilities(scope);
          assert.deepEqual(
            { usable: again.providers[0]!.canRunChildTask, refreshes },
            { usable: true, refreshes: 1 },
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );
  it.effect(
    "a role's provider and the parent's, both still being checked, hold a delegation for one wait",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-13T00:01:00.000Z"));
        const roleInstanceId = ProviderInstanceId.make("codex-alt");
        const installed = new Set<ProviderInstanceId>();
        const snapshot = (instanceId: ProviderInstanceId): ServerProvider => ({
          ...providerSnapshot({
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          ...(installed.has(instanceId) ? {} : { installed: false, status: "error" as const }),
          checkedAt: installed.has(instanceId)
            ? "2026-11-13T00:02:20.000Z"
            : "2026-11-13T00:00:00.000Z",
        });
        const snapshots = () => [snapshot(codexInstanceId), snapshot(roleInstanceId)];
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          ServerSettings.layerTest({
            delegatedTaskModelSelections: {
              general: { instanceId: roleInstanceId, model: "gpt-5.4" },
            },
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(snapshots),
            // Each provider's probe outlasts one wait piece.
            refreshInstance: (instanceId) =>
              Effect.sleep("80 seconds").pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    installed.add(instanceId);
                    return snapshots();
                  }),
                ),
              ),
          }),
          adapterRegistryLayer([codexInstanceId, roleInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          // The role's provider is checked first, then the parent's as its fallback.
          const delegating = yield* service
            .delegateTask(scope, {
              task: "Summarize the diff.",
              mode: "async",
              clientRequestId: "delegate-role-while-checking",
            })
            .pipe(Effect.flip, Effect.forkChild);
          yield* TestClock.adjust("50 seconds");
          const refused = yield* TestClock.withLive(
            Fiber.join(delegating).pipe(Effect.timeout("10 seconds")),
          );
          assert.equal(refused.code, "provider_unavailable");
          assert.isTrue(refused.message.endsWith("ask again for its result."), refused.message);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );
  it.effect(
    "requests that come while a provider's check runs wait for it, not for checks of their own",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-13T00:01:00.000Z"));
        let refreshes = 0;
        // A check can end without a new reading, as for an instance the registry no longer knows.
        const snapshot = (): ServerProvider => ({
          ...providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          installed: false,
          status: "error" as const,
          checkedAt: "2026-11-13T00:00:00.000Z",
        });
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => [snapshot()]),
            refreshInstance: () =>
              Effect.sync(() => {
                refreshes += 1;
              }).pipe(Effect.andThen(Effect.sleep("80 seconds")), Effect.as([snapshot()])),
          }),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const readings = yield* Effect.forEach([1, 2, 3], () =>
            service.capabilities(scope).pipe(Effect.forkChild),
          );
          yield* TestClock.adjust("50 seconds");
          for (const reading of readings) {
            const read = yield* TestClock.withLive(
              Fiber.join(reading).pipe(Effect.timeout("10 seconds")),
            );
            assert.include(
              read.providers[0]!.constraints,
              "A new check of this provider is still running; ask again for its result.",
            );
          }
          // Long after that check ended, none of the requests has started another.
          yield* TestClock.adjust("200 seconds");
          assert.equal(refreshes, 1);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect("delegates to a model only the parent project's folder config advertises", () =>
    Effect.gen(function* () {
      const opencodeInstanceId = ProviderInstanceId.make("opencode");
      const workspaceRoot = "/work/uni";
      const model = "uni/medium-local";
      const machineModels = [
        { slug: "opencode/big-pickle", name: "Big Pickle", isCustom: false, capabilities: null },
      ];
      const opencode: ServerProvider = {
        ...providerSnapshot({
          instanceId: opencodeInstanceId,
          driver: ProviderDriverKind.make("opencode"),
        }),
        models: machineModels,
        workspaceSnapshots: [
          {
            cwd: workspaceRoot,
            checkedAt: "2026-09-13T00:00:00.000Z",
            slashCommands: [],
            skills: [],
            models: [
              ...machineModels,
              { slug: model, name: "Medium Local", isCustom: false, capabilities: null },
            ],
          },
        ],
      };
      const commands: Array<unknown> = [];
      const task = {
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        providerInstanceId: opencodeInstanceId,
        model,
        status: "running",
        result: null,
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(commands.length > 0 ? [task] : [])
                : childProjection,
            ),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              return {
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
              } as never;
            }),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([opencode]),
          refreshInstance: () => Effect.succeed([opencode]),
          refreshWorkspaceSnapshot: () => Effect.succeed([opencode]),
        }),
        adapterRegistryLayer([opencodeInstanceId]),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedSome({ id: projectId, workspaceRoot } as never),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const capabilities = yield* service.capabilities(scope, { search: "local" });
        assert.deepEqual(
          capabilities.providers
            .find((provider) => provider.providerInstanceId === opencodeInstanceId)
            ?.models.map((listed) => listed.id),
          [model],
        );
        const result = yield* service.delegateTask(scope, {
          task: "Review the change.",
          target: { providerInstanceId: opencodeInstanceId, model },
          mode: "async",
          clientRequestId: "folder-scoped-model",
        });
        assert.equal(result.model, model);
        assert.deepEqual((commands[0] as { modelSelection: unknown }).modelSelection, {
          instanceId: opencodeInstanceId,
          model,
        });
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect("admits a multi-repository worktree and refuses a project with no repository", () =>
    Effect.gen(function* () {
      const multiRepoId = ProjectId.make("project:several-repos");
      const gitProjectId = ProjectId.make("project:git");
      const workspaceRoot = "/work/several-repos";
      const commands: Array<OrchestrationV2ServerCommand> = [];
      const task = {
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        providerInstanceId: codexInstanceId,
        model: "gpt-5.4",
        status: "running",
        result: null,
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? (() => {
                    const parent = parentProjection(commands.length > 0 ? [task] : []);
                    return {
                      ...parent,
                      thread: { ...parent.thread, worktreePath: null },
                    } as OrchestrationV2ThreadProjection;
                  })()
                : childProjection,
            ),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              return {
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
              } as never;
            }),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) => {
            const folders = {
              [projectId]: "/scratch",
              [multiRepoId]: workspaceRoot,
              [gitProjectId]: "/work/repo",
            };
            return Effect.succeedSome({ id, title: id, workspaceRoot: folders[id] } as never);
          },
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const notARepository = (cwd: string) =>
        new GitCommandError({
          operation: "GitVcsDriver.resolveCommit",
          command: "git rev-parse --verify HEAD^{commit}",
          cwd,
          detail: "fatal: not a git repository (or any of the parent directories): .git",
        });
      const layerService = OrchestratorMcpService.layer.pipe(
        Layer.provide(Layer.mock(CommandRunner.CommandRunner)({})),
        Layer.provide(
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            isNonGitProject: (id) => Effect.succeed(id !== gitProjectId),
            hasTaskFolder: (id) => Effect.succeed(id === multiRepoId),
          }),
        ),
        Layer.provide(
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            resolveCommit: ({ cwd, revision }) =>
              cwd === "/work/repo" && revision === "refs/remotes/origin/trunk"
                ? Effect.succeed({ commitSha: "a".repeat(40) })
                : Effect.fail(notARepository(cwd)),
            resolvePrimaryRemoteName: (cwd) => {
              assert.equal(cwd, "/work/repo");
              return Effect.succeed("origin");
            },
            resolveDefaultBranchName: () => Effect.succeed("trunk"),
          }),
        ),
        Layer.provide(dependencies),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const rejected = yield* Effect.result(
          service.delegateTask(scope, {
            task: "Review the changes.",
            role: "review",
            isolation: "worktree",
            clientRequestId: "worktree-no-repo",
          }),
        );
        assert.isTrue(Result.isFailure(rejected), "a worktree without a repository was accepted");
        if (Result.isFailure(rejected)) {
          assert.equal(rejected.failure.code, "invalid_request");
          assert.include(rejected.failure.message, "target.projectId");
        }
        assert.isEmpty(commands);
        const result = yield* service
          .delegateTask(scope, {
            task: "Add a line to a/README.md.",
            target: { projectId: multiRepoId },
            isolation: "worktree",
            mode: "async",
            clientRequestId: "worktree-several-repos",
          })
          .pipe(Effect.result);
        assert.isTrue(
          Result.isSuccess(result),
          `worktree isolation was refused: ${Result.isFailure(result) ? result.failure.message : ""}`,
        );
        assert.deepInclude(commands[0], {
          projectId: multiRepoId,
          workspaceStrategy: { type: "worktree", baseRef: "HEAD" },
        });
        yield* service.delegateTask(scope, {
          task: "Review the changes in the repository.",
          role: "review",
          target: { projectId: gitProjectId },
          isolation: "worktree",
          clientRequestId: "worktree-explicit-git-project",
        });
        assert.deepInclude(commands[1], {
          projectId: gitProjectId,
          workspaceStrategy: { type: "worktree", baseRef: "origin/trunk", startFromOrigin: true },
        });
      }).pipe(Effect.provide(layerService));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          MemoryAdmission.layerTest(),
          Layer.mock(PeerLinks.PeerLinks)({ enabled: Effect.succeed(false) }),
        ),
      ),
    ),
  );

  // docs/user/multi-repo-projects.md: each repository starts from the thread's base branch
  // where it has one, so the child's launch has to carry the parent's branch, not only its commit.
  it.live(
    "names the parent's branch as a worktree child's base so other repositories can match it",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const workspaceRoot = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-mcp-delegate-base-" }),
        );
        for (const args of [
          ["init", "-b", "main"],
          ["config", "user.email", "delegate@example.test"],
          ["config", "user.name", "Delegate"],
          ["commit", "--allow-empty", "-m", "main"],
          ["checkout", "-b", "release"],
          ["commit", "--allow-empty", "-m", "release"],
        ]) {
          yield* git.execute({ operation: "delegate-base-test", cwd: workspaceRoot, args });
        }
        const commands: Array<unknown> = [];
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
          status: "running",
          result: null,
        };
        const dependencies = Layer.mergeAll(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? (() => {
                      const parent = parentProjection(commands.length > 0 ? [task] : []);
                      return {
                        ...parent,
                        thread: { ...parent.thread, worktreePath: null, branch: "release" },
                      } as OrchestrationV2ThreadProjection;
                    })()
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({
            getById: () =>
              Effect.succeedSome({ id: projectId, title: "parent", workspaceRoot } as never),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            isNonGitProject: () => Effect.succeed(false),
          }),
          Layer.succeed(GitVcsDriver.GitVcsDriver, git),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* service.delegateTask(scope, {
            task: "Change a and b together.",
            isolation: "worktree",
            mode: "async",
            clientRequestId: "worktree-parent-branch",
          });
          const workspaceStrategy = (commands[0] as { workspaceStrategy?: unknown })
            .workspaceStrategy;
          assert.include(
            JSON.stringify(workspaceStrategy),
            "release",
            "the child's workspace names only the parent's commit, so other repositories fall back to their default branch",
          );
        }).pipe(
          Effect.provide(
            OrchestratorMcpService.layer.pipe(
              Layer.provide(Layer.mock(CommandRunner.CommandRunner)({})),
              Layer.provide(dependencies),
            ),
          ),
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            GitVcsDriver.layer.pipe(
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-delegate-base-" }),
              ),
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        ),
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            MemoryAdmission.layerTest(),
            Layer.mock(PeerLinks.PeerLinks)({ enabled: Effect.succeed(false) }),
          ),
        ),
      ),
  );

  it.effect("rejects delegation to a provider without a registered adapter", () =>
    Effect.gen(function* () {
      const forkOnlyInstanceId = ProviderInstanceId.make("forkOnly");
      const forkShadow = yield* buildUnavailableProviderSnapshot({
        driverKind: "forkOnly",
        instanceId: forkOnlyInstanceId,
        reason: "Driver 'forkOnly' is not registered in this build.",
        checkedAt: "2026-09-13T00:00:00.000Z",
      });
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          forkShadow,
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const byInstance = yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            target: { providerInstanceId: forkOnlyInstanceId },
            mode: "async",
            clientRequestId: "delegate-fork-1",
          })
          .pipe(Effect.flip);
        assert.equal(byInstance.code, "provider_unavailable");
        assert.isTrue(byInstance.message.includes("No V2 provider adapter is registered."));

        const byDriver = yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            target: { driverKind: ProviderDriverKind.make("forkOnly") },
            mode: "async",
            clientRequestId: "delegate-fork-2",
          })
          .pipe(Effect.flip);
        assert.equal(byDriver.code, "provider_unavailable");
        assert.isTrue(
          byDriver.message.includes("No V2 provider adapter is registered for driver forkOnly."),
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  const memoryShortage = {
    kind: "available",
    totalBytes: 8 * 1024 ** 3,
    availableBytes: 1024 ** 3,
    reserveBytes: 2 * 1024 ** 3,
  } as const;

  it.effect("refuses another machine's delegated task while memory is short here", () =>
    Effect.gen(function* () {
      const admission = yield* MemoryAdmission.MemoryAdmission;

      const refused = yield* OrchestratorMcpService.requireMemoryForDelegation(admission).pipe(
        Effect.flip,
      );

      assert.equal(refused.code, "memory_short");
      assert.include(refused.message, "1 GiB of 8 GiB is available, under the 2 GiB reserve");
    }).pipe(Effect.provide(MemoryAdmission.layerTest(memoryShortage))),
  );

  it.effect.each([
    { name: "project-disabled", disabled: true },
    { name: "account exhausted", window: "5h" },
    { name: "requested model exhausted", window: "seven_day_opus", explicit: true },
    { name: "inherited model exhausted", window: "seven_day_opus" },
    { name: "all accounts exhausted", window: "5h", allLimited: true },
    { name: "unknown-reset refusals", unknownReset: true, allLimited: true },
    {
      name: "inherited unknown-reset refusal",
      unknownReset: true,
      allLimited: true,
      inherited: true,
    },
    {
      name: "role default unknown-reset refusal",
      unknownReset: true,
      allLimited: true,
      roleDefault: true,
    },
    {
      name: "explicit account refuses recent unknown reset",
      unknownReset: true,
      namedAccount: true,
      allLimited: true,
    },
    { name: "subscription before API key", window: "5h", apiKey: true },
    { name: "saved failover order", window: "5h", ordered: true },
  ])("delegation checks $name", (row) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-08T00:03:00Z"));
      const altInstanceId = ProviderInstanceId.make("codex-alt");
      const driver = ProviderDriverKind.make("claudeAgent");
      const model = "claude-opus-5-5";
      const paidId = ProviderInstanceId.make("paid");
      const accounts = [
        codexInstanceId,
        ...("apiKey" in row || "ordered" in row ? [paidId] : []),
        altInstanceId,
      ].map((instanceId): ServerProvider => ({
        ...providerSnapshot({ instanceId, driver, model }),
        models: ["claude-sonnet-5-5", model].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: null,
        })),
        ...(instanceId === paidId && "apiKey" in row
          ? { auth: { status: "authenticated" as const, type: "apiKey" } }
          : {}),
        ...(("window" in row || "unknownReset" in row) &&
        (instanceId === codexInstanceId || "allLimited" in row)
          ? {
              usageLimits: {
                checkedAt: "2026-11-08T00:00:00Z",
                windows: [
                  {
                    id: "window" in row ? row.window! : "5h",
                    kind: "weekly" as const,
                    label: "Usage",
                    usedPercent: "unknownReset" in row ? 10 : 100,
                  },
                ],
              },
            }
          : {}),
      }));
      const shared = Layer.mergeAll(
        providerRegistryLayer(accounts),
        ServerSettings.layerTest({
          providerInstances: Object.fromEntries(
            accounts.map((account) => [account.instanceId, { driver, enabled: true }]),
          ),
          ...("roleDefault" in row
            ? { delegatedTaskModelSelections: { general: { instanceId: altInstanceId, model } } }
            : {}),
          providerInstanceFailoverOrder:
            "ordered" in row
              ? [codexInstanceId, altInstanceId, paidId]
              : [codexInstanceId, paidId, altInstanceId],
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [codexInstanceId]: { enabled: !("disabled" in row) } },
            },
          },
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getUsageLimitedProviderInstances: () =>
            Effect.succeed(
              new Map(
                "unknownReset" in row
                  ? accounts.map((account) => [
                      account.instanceId,
                      [{ resetAt: null, refusedAt: "2026-11-08T00:01:00Z" }],
                    ])
                  : [],
              ),
            ),
        }),
      );
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const task = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver,
        providerInstanceId: altInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Summarize the diff.",
        title: null,
        model,
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
      };
      let delegated = false;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(delegated ? [task] : [], { instanceId: codexInstanceId, model })
                : childProjection,
            ),
          isProviderInstanceEnabledForProject: ({ instanceId }) =>
            Effect.succeed(instanceId !== codexInstanceId || !("disabled" in row)),
          assertProviderInstanceEnabled: ({ projectId, instanceId }) =>
            instanceId === codexInstanceId && "disabled" in row
              ? Effect.fail(
                  new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                    projectId,
                    instanceId,
                  }),
                )
              : Effect.void,
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  delegated = true;
                }),
              ),
              Effect.as({
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                ],
              } as never),
            ),
        }),
        shared,
        AccountRouting.layer.pipe(
          Layer.provide(Layer.mergeAll(shared, Layer.mock(ProviderMcp.ProviderMcp)({}))),
        ),
        adapterRegistryLayer(accounts.map((account) => account.instanceId)),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const request = service.delegateTask(scope, {
          task: "Summarize the diff.",
          ...("inherited" in row || "roleDefault" in row
            ? {}
            : {
                target:
                  "namedAccount" in row
                    ? { providerInstanceId: codexInstanceId }
                    : { driverKind: driver, ...("explicit" in row ? { model } : {}) },
              }),
          mode: "async",
          clientRequestId: "delegate-driver-skip-disabled-1",
        });
        if ("allLimited" in row) {
          const error = yield* Effect.flip(request);
          assert.equal(error.code, "provider_unavailable");
          assert.include(error.message, "usage-limited");
          assert.equal((yield* Ref.get(dispatched)).length, 0);
          return;
        }
        const result = yield* request;
        assert.equal(result.status, "running");
        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 1);
        const command = commands[0] as {
          modelSelection: { instanceId: string; model: string };
        };
        assert.equal(
          command.modelSelection.instanceId,
          "namedAccount" in row ? codexInstanceId : altInstanceId,
        );
        assert.equal(command.modelSelection.model, "disabled" in row ? "claude-sonnet-5-5" : model);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect.each([
    { name: "inherited account", alternateModel: false },
    { name: "only account advertising the model", alternateModel: true },
  ])(
    "retrying an accepted driver-only delegation preserves the $name after candidates are disabled or limited",
    ({ alternateModel }) =>
      Effect.gen(function* () {
        const altInstanceId = ProviderInstanceId.make("codex-alt");
        const selection = {
          instanceId: alternateModel ? altInstanceId : codexInstanceId,
          model: alternateModel ? "gpt-5.5" : "gpt-5.4",
        };
        const target = { driverKind: ProviderDriverKind.make("codex"), model: selection.model };
        const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const accepted = yield* Ref.make(false);
        const everyCandidateDisabled = yield* Ref.make(false);
        const limit = yield* Ref.make<AccountRouting.LaunchLimit | null>(null);
        const task = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: selection.instanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: selection.model,
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            getThreadRecords: (threadId) =>
              Effect.gen(function* () {
                const isAccepted = yield* Ref.get(accepted);
                if (threadId !== parentThreadId) return childProjection;
                const first = (yield* Ref.get(dispatched))[0] as
                  | { commandId: CommandId }
                  | undefined;
                // A retry finds the task under the id its request key derives.
                return parentProjection(
                  isAccepted && first !== undefined
                    ? [{ ...task, id: derive.delegatedTaskNode({ commandId: first.commandId }) }]
                    : [],
                );
              }),
            getThreadShell: (id) =>
              Effect.gen(function* () {
                const command = (yield* Ref.get(dispatched))[0] as { commandId: CommandId };
                assert.equal(id, derive.delegatedTaskThread({ commandId: command.commandId }));
                return { ...liveThreadShell(id), modelSelection: selection };
              }),
            hasReceipt: () => Ref.get(accepted),
            isProviderInstanceEnabledForProject: () =>
              Ref.get(everyCandidateDisabled).pipe(Effect.map((disabled) => !disabled)),
            assertProviderInstanceEnabled: ({ projectId, instanceId }) =>
              Effect.all([Ref.get(accepted), Ref.get(everyCandidateDisabled)]).pipe(
                Effect.flatMap(([isAccepted, disabled]) =>
                  isAccepted || !disabled
                    ? Effect.void
                    : Effect.fail(
                        new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                          projectId,
                          instanceId,
                        }),
                      ),
                ),
              ),
            dispatch: (command) =>
              Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                Effect.andThen(Ref.set(accepted, true)),
                Effect.as({
                  sequence: 1,
                  storedEvents: [
                    {
                      sequence: 1,
                      commandId: null,
                      event: {
                        type: "subagent.updated",
                        payload: {
                          ...task,
                          id: derive.delegatedTaskNode({ commandId: command.commandId }),
                        },
                      },
                    },
                  ],
                } as never),
              ),
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            providerSnapshot({
              instanceId: altInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: selection.model,
            }),
          ]),
          adapterRegistryLayer([codexInstanceId, altInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          Layer.mock(AccountRouting.AccountRouting)({
            launchLimit: () => Ref.get(limit),
            failoverLaunch: (input) =>
              Effect.succeed({ selection: input.selection, failover: null }),
            accountsWithRoom: () =>
              Ref.get(limit).pipe(
                Effect.map((limited) =>
                  limited === null
                    ? [{ ...selection, mcpSignInsNeeded: [], onCredits: false }]
                    : [],
                ),
              ),
          }),
          ServerSettings.layerTest(),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const first = yield* service.delegateTask(scope, {
            task: "Summarize the diff.",
            target,
            mode: "async",
            clientRequestId: "delegate-driver-retry-after-disable-1",
          });
          assert.equal(first.status, "running");
          assert.equal(first.providerInstanceId, selection.instanceId);
          assert.equal(first.model, selection.model);
          assert.equal(first.childThreadId, childThreadId);
          const firstCommand = (yield* Ref.get(dispatched))[0] as {
            modelSelection: ModelSelection;
          };
          assert.deepEqual(firstCommand.modelSelection, selection);

          assert.deepEqual(
            yield* service.delegateTask(scope, {
              task: "Summarize the diff.",
              target,
              mode: "async",
              clientRequestId: "delegate-driver-retry-after-disable-1",
            }),
            first,
          );

          const reused = yield* service
            .delegateTask(scope, {
              task: "Review a different change.",
              target,
              mode: "async",
              clientRequestId: "delegate-driver-retry-after-disable-1",
            })
            .pipe(Effect.flip);
          assert.equal(reused.code, "invalid_request");
          assert.include(reused.message, "clientRequestId-reused");
          assert.equal((yield* Ref.get(dispatched)).length, 2);

          yield* Ref.set(everyCandidateDisabled, true);
          yield* Ref.set(limit, {
            instanceId: selection.instanceId,
            limitedUntil: "2026-11-04T06:33:00.000Z",
          });

          const retry = yield* service.delegateTask(scope, {
            task: "Summarize the diff.",
            target,
            mode: "async",
            clientRequestId: "delegate-driver-retry-after-disable-1",
          });
          assert.deepEqual(retry, first);

          const commands = yield* Ref.get(dispatched);
          assert.equal(commands.length, 3);
          const retryCommand = commands[2] as {
            modelSelection: { instanceId: string; model: string };
          };
          assert.deepEqual(retryCommand.modelSelection, selection);

          // New work onto the limited account fails before a thread exists.
          yield* Ref.set(everyCandidateDisabled, false);
          yield* Ref.set(accepted, false);
          const limited = yield* service
            .delegateTask(scope, {
              task: "Summarize the diff.",
              target: { ...target, providerInstanceId: selection.instanceId },
              mode: "async",
              clientRequestId: "delegate-driver-retry-after-disable-2",
            })
            .pipe(Effect.flip);
          assert.equal(limited.code, "provider_unavailable");
          assert.include(limited.message, "2026-11-04T06:33:00.000Z");
          assert.equal((yield* Ref.get(dispatched)).length, 3);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );
  it.effect.each(["async", "wait"] as const)(
    "prepares a delegated child whose %s caller goes away after its run commits",
    (mode) =>
      Effect.gen(function* () {
        const runCommitted = yield* Deferred.make<void>();
        const wakePolicies = yield* Ref.make<ReadonlyArray<string>>([]);
        const finishDispatch = yield* Deferred.make<void>();
        const prepared = yield* Deferred.make<void>();
        const childRunId = RunId.make("run:mcp-delegate-caller-gone");
        const task = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: "gpt-5.4",
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(threadId === parentThreadId ? parentProjection([]) : childProjection),
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            assertProviderInstanceEnabled: () => Effect.void,
            dispatch: (command) =>
              command.type === "delegated_task.wake-policy"
                ? Ref.update(wakePolicies, (policies) => [
                    ...policies,
                    command.completionWake,
                  ]).pipe(Effect.as({ sequence: 3, storedEvents: [] } as never))
                : Deferred.succeed(runCommitted, undefined).pipe(
                    Effect.andThen(Deferred.await(finishDispatch)),
                    Effect.as({
                      sequence: 2,
                      storedEvents: [
                        {
                          sequence: 1,
                          commandId: null,
                          event: { type: "subagent.updated", payload: task },
                        },
                        {
                          sequence: 2,
                          commandId: null,
                          event: {
                            type: "run.created",
                            threadId: childThreadId,
                            payload: { id: childRunId, workspacePreparation: { type: "root" } },
                          },
                        },
                      ],
                    } as never),
                  ),
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          ServerSettings.layerTest(),
        );
        const layerService = OrchestratorMcpService.layer.pipe(
          Layer.provide(Layer.mock(CommandRunner.CommandRunner)({})),
          Layer.provide(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: (input) =>
                input.runId === childRunId ? Deferred.succeed(prepared, undefined) : Effect.void,
            }),
          ),
          Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const delegation = yield* Effect.forkChild(
            service.delegateTask(scope, {
              task: "Summarize the diff.",
              target: { driverKind: ProviderDriverKind.make("codex") },
              mode,
              clientRequestId: `delegate-caller-gone-${mode}`,
            }),
          );
          yield* Deferred.await(runCommitted);
          yield* Effect.sync(() => delegation.interruptUnsafe());
          yield* Deferred.succeed(finishDispatch, undefined);
          yield* Fiber.await(delegation);
          yield* Deferred.await(prepared);
          assert.deepEqual(yield* Ref.get(wakePolicies), mode === "wait" ? ["always"] : []);
        }).pipe(Effect.provide(layerService.pipe(Layer.provide(layerDependencies))));
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            MemoryAdmission.layerTest(),
            Layer.mock(PeerLinks.PeerLinks)({ enabled: Effect.succeed(false) }),
          ),
        ),
      ),
  );

  it.effect.each([
    { held: false, preparedBy: "the delegation" },
    { held: true, preparedBy: "its memory admission" },
  ] as const)(
    "a delegated worktree child held=$held for memory is prepared by $preparedBy",
    ({ held }) =>
      Effect.gen(function* () {
        const childRunId = RunId.make("run:mcp-delegate-held-child");
        const prepared = yield* Ref.make<ReadonlyArray<string>>([]);
        const task = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: "gpt-5.4",
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId ? parentProjection([task]) : childProjection,
              ),
            getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            assertProviderInstanceEnabled: () => Effect.void,
            dispatch: () =>
              Effect.succeed({
                sequence: 2,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                  {
                    sequence: 2,
                    commandId: null,
                    event: {
                      type: "run.created",
                      threadId: childThreadId,
                      payload: {
                        id: childRunId,
                        workspacePreparation: { type: "root" },
                        ...(held
                          ? { memoryAdmission: { waitingSince: DateTime.makeUnsafe(0) } }
                          : {}),
                      },
                    },
                  },
                ],
              } as never),
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          ServerSettings.layerTest(),
        );
        const layerService = OrchestratorMcpService.layer.pipe(
          Layer.provide(Layer.mock(CommandRunner.CommandRunner)({})),
          Layer.provide(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              prepareRun: (input) => Ref.update(prepared, (runs) => [...runs, input.runId]),
            }),
          ),
          Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* service.delegateTask(scope, {
            task: "Summarize the diff.",
            target: { driverKind: ProviderDriverKind.make("codex") },
            mode: "async",
            clientRequestId: `delegate-held-${held}`,
          });
        }).pipe(Effect.provide(layerService.pipe(Layer.provide(layerDependencies))));

        assert.deepEqual(yield* Ref.get(prepared), held ? [] : [childRunId]);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            MemoryAdmission.layerTest(held ? memoryShortage : null),
            Layer.mock(PeerLinks.PeerLinks)({ enabled: Effect.succeed(false) }),
          ),
        ),
      ),
  );

  const spawnDependencies = (input: {
    readonly tasks: Ref.Ref<ReadonlyArray<Record<string, unknown>>>;
    readonly dispatched: Ref.Ref<ReadonlyArray<OrchestrationV2ServerCommand>>;
    readonly parentWorktreePath?: string;
    /** Holds each dispatch open this long on the test clock, so concurrent calls overlap. */
    readonly dispatchDelay?: Duration.Input;
    /** Completes when the first dispatch starts, before its delay. */
    readonly dispatchStarted?: Deferred.Deferred<void>;
    readonly childRuns?: ReadonlyArray<Record<string, unknown>>;
  }) =>
    Layer.mergeAll(
      NodeServices.layer,
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadEventSequence: () => Effect.succeed(0),
        getThreadRecords: (threadId) =>
          threadId === parentThreadId
            ? Ref.get(input.tasks).pipe(
                Effect.map((tasks) => {
                  const parent = parentProjection(tasks);
                  return {
                    ...parent,
                    thread: { ...parent.thread, worktreePath: input.parentWorktreePath ?? null },
                  } as OrchestrationV2ThreadProjection;
                }),
              )
            : Effect.succeed(
                input.childRuns === undefined
                  ? childProjection
                  : ({ ...childProjection, runs: input.childRuns } as never),
              ),
        getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
        hasReceipt: () => Effect.succeed(false),
        isProviderInstanceEnabledForProject: () => Effect.succeed(true),
        assertProviderInstanceEnabled: () => Effect.void,
        dispatch: (command) =>
          Effect.gen(function* () {
            yield* Ref.update(input.dispatched, (commands) => [...commands, command]);
            if (input.dispatchStarted !== undefined) {
              yield* Deferred.succeed(input.dispatchStarted, undefined);
            }
            if (input.dispatchDelay !== undefined) yield* Effect.sleep(input.dispatchDelay);
            const tasks = yield* Ref.get(input.tasks);
            const request = command.type === "delegated_task.request" ? command : undefined;
            const task = {
              id:
                request === undefined
                  ? NodeId.make(`node:mcp-scope-task-${tasks.length}`)
                  : derive.delegatedTaskNode({ commandId: request.commandId }),
              threadId: parentThreadId,
              runId: parentRunId,
              parentNodeId,
              origin: "app_owned",
              createdBy: "agent",
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: codexInstanceId,
              providerThreadId: null,
              childThreadId,
              nativeTaskRef: null,
              prompt: request?.task ?? "Fix it.",
              title: null,
              model: "gpt-5.4",
              status: "running",
              result: null,
              startedAt: null,
              completedAt: null,
              ...(request?.scopeKey === undefined ? {} : { scopeKey: request.scopeKey }),
              ...(request?.worktreeTarget === undefined
                ? {}
                : { worktreeTarget: request.worktreeTarget }),
              ...(request?.review === undefined
                ? {}
                : { review: { ...request.review, ...request.reviewEvidence } }),
            };
            yield* Ref.set(input.tasks, [...tasks, task]);
            return {
              sequence: 1,
              storedEvents: [
                {
                  sequence: 1,
                  commandId: null,
                  event: { type: "subagent.updated", payload: task },
                },
              ],
            } as never;
          }),
      }),
      providerRegistryLayer([
        providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          model: "gpt-5.4",
        }),
      ]),
      adapterRegistryLayer([codexInstanceId]),
      Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          Effect.succeedSome({ id, title: "Repo", workspaceRoot: "/repos/app" } as never),
      }),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(RemoteDelegation.RemoteDelegation)({}),
      Layer.mock(CommandRunner.CommandRunner)({}),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      ServerSettings.layerTest(),
    );

  it.effect.each([
    { memory: "short", waitForMemory: true, status: "queued", reason: "Memory is short" },
    { memory: "free", waitForMemory: undefined, status: "running", reason: undefined },
  ] as const)(
    "a delegation asked for while memory is $memory is sent with waitForMemory $waitForMemory",
    ({ memory, waitForMemory, status, reason }) =>
      Effect.gen(function* () {
        const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        // The run the orchestrator makes of each: held in the memory admission queue, or started.
        const childRun = {
          id: RunId.make("run:mcp-memory-child"),
          threadId: childThreadId,
          ordinal: 1,
          status: memory === "short" ? "starting" : "running",
          ...(memory === "short"
            ? { memoryAdmission: { waitingSince: DateTime.makeUnsafe(0) } }
            : {}),
          providerInstanceId: codexInstanceId,
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
          rootNodeId: NodeId.make("node:mcp-memory-child-root"),
          activeAttemptId: null,
          startedAt: null,
          completedAt: null,
        };

        const result = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.delegateTask(scope, {
            task: "Summarize the diff.",
            target: { providerInstanceId: codexInstanceId },
            mode: "async",
            clientRequestId: `delegate-memory-${memory}`,
          });
        }).pipe(
          Effect.provide(
            layerOrchestratorServiceWithGit(
              {},
              MemoryAdmission.layerTest(memory === "short" ? memoryShortage : null),
            ).pipe(Layer.provide(spawnDependencies({ tasks, dispatched, childRuns: [childRun] }))),
          ),
        );

        const [command] = yield* Ref.get(dispatched);
        assert.equal(command?.type, "delegated_task.request");
        if (command?.type !== "delegated_task.request") return;
        assert.equal(command.waitForMemory, waitForMemory);
        assert.equal(result.status, status);
        if (reason === undefined) assert.isUndefined(result.queuedReason);
        else assert.include(result.queuedReason, reason);
      }),
  );

  it.effect("a delegation naming the work of a running task returns that task", () =>
    Effect.gen(function* () {
      const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const delegate = (scopeKey: string) =>
          service.delegateTask(scope, { task: "Fix it.", mode: "async", scopeKey });

        const first = yield* delegate("AB#8019");
        const again = yield* delegate("AB#8019");
        assert.equal(again.taskId, first.taskId);
        assert.isTrue(again.existingForScopeKey);
        assert.isUndefined(first.existingForScopeKey);
        assert.equal((yield* Ref.get(dispatched)).length, 1);

        yield* delegate("AB#8020");
        assert.equal((yield* Ref.get(dispatched)).length, 2);

        // A review must not be handed an implementation task as if it were its own.
        const review = yield* service
          .delegateTask(scope, {
            task: "Review it.",
            mode: "async",
            scopeKey: "AB#8019",
            role: "review",
          })
          .pipe(Effect.flip);
        assert.equal(review.code, "invalid_request");
        assert.equal((yield* Ref.get(dispatched)).length, 2);

        // Finished work no longer holds its key.
        yield* Ref.update(tasks, (all) => all.map((task) => ({ ...task, status: "completed" })));
        const fresh = yield* delegate("AB#8019");
        assert.notEqual(fresh.taskId, first.taskId);
        assert.equal((yield* Ref.get(dispatched)).length, 3);
      }).pipe(
        Effect.provide(
          layerOrchestratorService.pipe(Layer.provide(spawnDependencies({ tasks, dispatched }))),
        ),
      );
    }),
  );

  it.effect("two delegations naming the same work at once start one task", () =>
    Effect.gen(function* () {
      const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const delegate = service.delegateTask(scope, {
          task: "Fix it.",
          mode: "async",
          scopeKey: "AB#8019",
        });
        const both = yield* Effect.all([delegate, delegate], { concurrency: 2 }).pipe(
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 second");
        const [first, second] = yield* Fiber.join(both);
        assert.equal(second.taskId, first.taskId);
        assert.equal((yield* Ref.get(dispatched)).length, 1);
      }).pipe(
        Effect.provide(
          layerOrchestratorService.pipe(
            Layer.provide(spawnDependencies({ tasks, dispatched, dispatchDelay: "1 second" })),
          ),
        ),
      );
    }),
  );

  it.effect(
    "a review in its own worktree is pinned to the checkout's commit, and its retry accepted",
    () =>
      Effect.gen(function* () {
        const head = "a".repeat(40);
        const tree = "b".repeat(40);
        const answers: Record<string, string> = {
          "rev-parse HEAD": head,
          [`rev-parse ${head}^{tree}`]: tree,
          "symbolic-ref --quiet --short HEAD": "cs/review-me",
        };
        const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const declaredOnly = {
            task: "Review it.",
            mode: "async" as const,
            isolation: "worktree" as const,
            clientRequestId: "review-declared-only",
            workflowParticipation: {
              participant: "critic",
              rounds: [{ id: "one", participants: [{ id: "critic", role: "review" }] }],
            },
          } as const;
          const input = yield* decodeDelegateInput({
            task: "Review it.\n\n[T3 review record] Then check the docs.",
            mode: "async" as const,
            isolation: "worktree" as const,
            clientRequestId: "review-retry",
            role: "review" as const,
          });
          const delegate = service.delegateTask(scope, input);
          const first = yield* delegate;
          const again = yield* delegate;
          // Cutting the caller's text where a server note could start is another task.
          const cut = yield* service
            .delegateTask(scope, { ...input, task: "Review it." })
            .pipe(Effect.flip);
          assert.equal(cut.code, "invalid_request");
          assert.equal(again.taskId, first.taskId);
          const [command] = yield* Ref.get(dispatched);
          assert.equal(command?.type, "delegated_task.request");
          if (command?.type !== "delegated_task.request") return;
          assert.deepEqual(command.review, { head });
          assert.deepEqual(command.reviewEvidence?.subject, { head, tree, branch: "cs/review-me" });
          assert.deepInclude(command.workspaceStrategy, { type: "worktree", baseRef: head });
          assert.include(command.task, `created at commit ${head} (branch cs/review-me)`);
          // A review role that only the workflow declares is a review: it counts a round and is pinned.
          yield* service.delegateTask(scope, yield* decodeDelegateInput(declaredOnly));
          const declared = (yield* Ref.get(dispatched))[1];
          assert.equal(declared?.type, "delegated_task.request");
          if (declared?.type !== "delegated_task.request") return;
          assert.deepEqual(declared.review, { head });
          assert.deepEqual(declared.reviewEvidence?.subject, {
            head,
            tree,
            branch: "cs/review-me",
          });
          // A workflow target naming this local environmentId is normalized to a local target.
          yield* service.delegateTask(
            scope,
            yield* decodeDelegateInput({
              task: "Local workflow target.",
              mode: "async" as const,
              clientRequestId: "local-env-workflow-target",
              workflowParticipation: {
                participant: "builder",
                rounds: [
                  {
                    id: "r1",
                    participants: [
                      {
                        id: "builder",
                        targets: [
                          {
                            environmentId: scope.environmentId,
                            providerInstanceId: "codex",
                            model: "gpt-5.3-codex",
                          },
                          {
                            environmentId: scope.environmentId,
                          },
                          {
                            environmentId: "env-remote-peer",
                            providerInstanceId: "codex",
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            }),
          );
          const localWorkflow = (yield* Ref.get(dispatched))[2];
          assert.equal(localWorkflow?.type, "delegated_task.request");
          if (localWorkflow?.type !== "delegated_task.request") return;
          assert.deepEqual(
            localWorkflow.workflowParticipation?.rounds?.[0]?.participants[0]?.targets,
            [
              { providerInstanceId: ProviderInstanceId.make("codex"), model: "gpt-5.3-codex" },
              { anyCompatible: true },
              {
                environmentId: EnvironmentId.make("env-remote-peer"),
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
            ],
          );
        }).pipe(
          Effect.provide(
            layerOrchestratorServiceWithGit({
              execute: ({ args }) =>
                Effect.succeed({
                  exitCode: answers[args.join(" ")] === undefined ? 1 : 0,
                  stdout: answers[args.join(" ")] ?? "",
                } as never),
              resolveCommit: () => Effect.succeed({ commitSha: head }),
            }).pipe(Layer.provide(spawnDependencies({ tasks, dispatched }))),
          ),
        );
      }),
  );

  it.effect.each(["explicit", "fetched", "missing", "default"] as const)(
    "uses the %s worktree starting commit at delegation admission",
    (scenario) =>
      Effect.gen(function* () {
        const parentHead = "a".repeat(40);
        const requested = "b".repeat(40);
        const tree = "c".repeat(40);
        let fetched = false;
        const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const input = {
            task: "Review it.",
            role: "review" as const,
            isolation: "worktree" as const,
            ...(scenario === "default" ? {} : { worktreeCommit: requested }),
          };
          const result = yield* Effect.result(service.delegateTask(scope, input));
          if (scenario === "missing") {
            assert.equal(
              result._tag === "Failure" && result.failure.code,
              "worktree_commit_unavailable",
            );
            assert.deepEqual(yield* Ref.get(dispatched), []);
            return;
          }
          assert.equal(result._tag, "Success");
          const [command] = yield* Ref.get(dispatched);
          assert.equal(command?.type, "delegated_task.request");
          if (command?.type !== "delegated_task.request") return;
          const head = scenario === "default" ? parentHead : requested;
          assert.deepInclude(command.workspaceStrategy, { type: "worktree", baseRef: head });
          assert.equal(command.review?.head, head);
          assert.equal(command.reviewEvidence?.subject?.head, head);
          assert.equal(fetched, scenario === "fetched");
        }).pipe(
          Effect.provide(
            layerOrchestratorServiceWithGit({
              execute: ({ args }) => {
                const answers: Record<string, string> = {
                  "rev-parse HEAD": parentHead,
                  [`rev-parse ${requested}^{tree}`]: tree,
                };
                const stdout = answers[args.join(" ")];
                return Effect.succeed({
                  exitCode: stdout === undefined ? 1 : 0,
                  stdout: stdout ?? "",
                } as never);
              },
              resolveCommit: ({ revision }) =>
                Effect.sync(() => ({
                  commitSha:
                    scenario === "missing" || (scenario === "fetched" && !fetched)
                      ? parentHead
                      : revision,
                })),
              fetchCommit: ({ commitSha }) =>
                Effect.sync(() => {
                  assert.equal(commitSha, requested);
                  fetched = true;
                  return { fetchedFrom: "origin", remoteNames: ["origin"] };
                }),
            }).pipe(Layer.provide(spawnDependencies({ tasks, dispatched }))),
          ),
        );
      }),
  );

  it.effect("refuses a reused local request ID with a different worktree commit", () =>
    Effect.gen(function* () {
      const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const dependencies = spawnDependencies({ tasks, dispatched });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const input = {
          task: "Check this revision.",
          isolation: "worktree" as const,
          worktreeCommit: "b".repeat(40),
          clientRequestId: "local-pinned-replay",
        };
        yield* service.delegateTask(scope, input);
        const error = yield* service
          .delegateTask(scope, {
            ...input,
            worktreeCommit: "c".repeat(40),
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "invalid_request");
        assert.include(error.message, "different worktree commit");
        assert.equal((yield* Ref.get(dispatched)).length, 1);
      }).pipe(
        Effect.provide(
          layerOrchestratorServiceWithGit({
            resolveCommit: ({ revision }) => Effect.succeed({ commitSha: revision }),
          }).pipe(Layer.provide(dependencies)),
        ),
      );
    }),
  );

  it.effect.each(["isolation", "reviewTarget"] as const)(
    "reports the specific worktreeCommit conflict with %s",
    (conflict) =>
      Effect.gen(function* () {
        const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const head = "b".repeat(40);
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const error = yield* service
            .delegateTask(scope, {
              task: "Review this revision.",
              role: "review",
              worktreeCommit: head,
              ...(conflict === "reviewTarget"
                ? { isolation: "worktree" as const, reviewTarget: { path: "/checkout", head } }
                : {}),
            })
            .pipe(Effect.flip);
          assert.equal(error.code, "invalid_request");
          assert.equal(
            error.message,
            conflict === "isolation"
              ? 'worktreeCommit requires isolation "worktree".'
              : "Pass either worktreeCommit or reviewTarget.",
          );
        }).pipe(
          Effect.provide(
            layerOrchestratorService.pipe(Layer.provide(spawnDependencies({ tasks, dispatched }))),
          ),
        );
      }),
  );

  it.effect("a review keeps the commit it read when the parent moves before it starts", () =>
    Effect.gen(function* () {
      const head = "a".repeat(40);
      const moved = "c".repeat(40);
      const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* service.delegateTask(scope, {
          task: "Review it.",
          mode: "async",
          role: "review",
          isolation: "worktree",
          clientRequestId: "review-moved-parent",
        });
        const [command] = yield* Ref.get(dispatched);
        assert.equal(command?.type, "delegated_task.request");
        if (command?.type !== "delegated_task.request") return;
        assert.deepEqual(command.review, { head });
        assert.deepEqual(command.reviewEvidence?.subject, { head });
        assert.deepInclude(command.workspaceStrategy, { type: "worktree", baseRef: head });
      }).pipe(
        Effect.provide(
          layerOrchestratorServiceWithGit({
            execute: ({ args }) =>
              Effect.succeed({
                exitCode: args.join(" ") === "rev-parse HEAD" ? 0 : 1,
                stdout: args.join(" ") === "rev-parse HEAD" ? head : "",
              } as never),
            // The parent committed again after the probe read its checkout.
            resolveCommit: () => Effect.succeed({ commitSha: moved }),
          }).pipe(Layer.provide(spawnDependencies({ tasks, dispatched }))),
        ),
      );
    }),
  );

  it.effect.each([
    { before: "recorded an approval", verdict: "approved" as const },
    { before: "recorded changes", verdict: "changes_required" as const },
    { before: "left no record", verdict: undefined },
    { before: "recorded an approval in a re-planned part", verdict: "approved" as const, part: 2 },
  ])(
    "a review that can be recorded covers the whole change after a round that $before",
    ({ verdict, part = 1 }) =>
      Effect.gen(function* () {
        const head = "a".repeat(40);
        const earlier = "e".repeat(40);
        const base = "b".repeat(40);
        const round = (
          inPart: number,
          ended: string,
          commit: string,
          recorded: typeof verdict,
        ) => ({
          id: NodeId.make(`node:earlier-review:${inPart}`),
          origin: "app_owned",
          status: ended,
          childThreadId,
          review: {
            part: inPart,
            round: 1,
            head: commit,
            subject: { head: commit },
            ...(recorded === undefined ? {} : { outcome: { verdict: recorded } }),
          },
        });
        const reviewedAt = (commit: string) => [
          ...(part === 1 ? [] : [round(1, "completed", commit, "approved")]),
          round(part, "completed", commit, verdict),
        ];
        const answered: Record<string, string> = {
          "rev-parse HEAD": head,
          [`merge-base ${earlier} ${head}`]: earlier,
          [`merge-base origin/main ${head}`]: base,
          [`cherry ${head} ${earlier} ${earlier}`]: "",
          [`cherry ${earlier} ${head} ${base}`]: `+ ${head}`,
        };
        const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>(reviewedAt(head));
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const review = (clientRequestId: string) =>
            service.delegateTask(scope, {
              task: "Review it.",
              mode: "async",
              role: "review",
              isolation: "worktree",
              clientRequestId,
            });
          // Asking again for the same commit, then after one more commit.
          const same = yield* review("same-commit").pipe(
            Effect.as("started"),
            Effect.catch((error) => Effect.succeed(error.code)),
          );
          assert.equal(same, "started");
          yield* Ref.set(tasks, reviewedAt(earlier));
          yield* review("next-commit");
          const command = (yield* Ref.get(dispatched)).at(-1);
          assert.equal(command?.type, "delegated_task.request");
          if (command?.type !== "delegated_task.request") return;
          // Its record claims the whole commit, so nothing narrows what its reviewer is told to read.
          assert.notInclude(command.task, "previous round");
          assert.deepEqual(command.review, { head });
        }).pipe(
          Effect.provide(
            layerOrchestratorServiceWithGit({
              execute: ({ args }) =>
                Effect.succeed({
                  exitCode: answered[args.join(" ")] === undefined ? 1 : 0,
                  stdout: answered[args.join(" ")] ?? "",
                } as never),
              resolvePrimaryRemoteName: () => Effect.succeed("origin"),
              resolveDefaultBranchName: () => Effect.succeed("main"),
              resolveCommit: () => Effect.succeed({ commitSha: head }),
            }).pipe(Layer.provide(spawnDependencies({ tasks, dispatched }))),
          ),
        );
      }),
  );

  it.effect(
    "a shared review compares the target checkout while the parent HEAD stays unchanged",
    () =>
      Effect.gen(function* () {
        const parentPath = NodePath.resolve("coordinator");
        const targetPath = NodePath.resolve("review-candidate");
        const parentHead = "a".repeat(40);
        const previousHead = "b".repeat(40);
        const targetHead = "c".repeat(40);
        const completedReview = (
          id: string,
          worktree: string,
          head: string,
          verdict: "approved" | "blocked" | "unstated" = "approved",
        ) => ({
          id: NodeId.make(id),
          origin: "app_owned",
          status: "completed",
          childThreadId,
          review: { part: 1, round: 1, head, worktree, outcome: { verdict } },
        });
        const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([
          completedReview("node:parent-review", parentPath, parentHead),
          completedReview("node:target-review", targetPath, previousHead),
        ]);
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const input = {
            task: "Review the candidate.",
            role: "review" as const,
            isolation: "shared" as const,
            reviewTarget: { path: targetPath, head: targetHead },
          };
          const result = yield* service.delegateTask(scope, input).pipe(Effect.result);
          assert.isTrue(
            Result.isSuccess(result),
            Result.isFailure(result) ? result.failure.message : "",
          );
          const [request] = yield* Ref.get(dispatched);
          assert.propertyVal(request, "type", "delegated_task.request");
          if (request?.type !== "delegated_task.request") return;
          assert.deepInclude(request.review, { head: targetHead, worktree: targetPath });
          assert.deepInclude(request.reviewEvidence?.subject, {
            head: targetHead,
            path: targetPath,
          });
          assert.include(request.task, targetPath);
          assert.include(request.task, targetHead);

          yield* Ref.set(tasks, [completedReview("node:target-done", targetPath, targetHead)]);
          assert.equal(
            (yield* service.delegateTask(scope, input).pipe(Effect.flip)).code,
            "review_unchanged",
          );
          const stale = { ...input, reviewTarget: { path: targetPath, head: previousHead } };
          const refused = yield* service.delegateTask(scope, stale).pipe(Effect.flip);
          assert.equal(refused.code, "invalid_request");
          assert.include(refused.message, targetHead);
          assert.lengthOf(yield* Ref.get(dispatched), 1);
        }).pipe(
          Effect.provide(
            layerOrchestratorServiceWithGit({
              execute: ({ cwd, args }) => {
                const head = cwd === targetPath ? targetHead : parentHead;
                const stdout =
                  args.join(" ") === "rev-parse HEAD"
                    ? head
                    : args.join(" ") === "rev-parse --show-toplevel HEAD --symbolic-full-name HEAD"
                      ? `${cwd}\n${head}\nHEAD`
                      : args.join(" ") === "status --porcelain --untracked-files=no"
                        ? ""
                        : undefined;
                return Effect.succeed({
                  exitCode: stdout === undefined ? 1 : 0,
                  stdout: stdout ?? "",
                } as never);
              },
              resolvePrimaryRemoteName: () => Effect.succeed("origin"),
              resolveDefaultBranchName: () => Effect.succeed("main"),
              listWorktreePaths: () => Effect.succeed([parentPath]),
            }).pipe(
              Layer.provide(
                spawnDependencies({ tasks, dispatched, parentWorktreePath: parentPath }),
              ),
            ),
          ),
        );
      }),
  );

  const targetPath = NodePath.resolve("review-candidate");
  const targetHead = "c".repeat(40);
  const targetInput = {
    task: "Review the candidate.",
    role: "review" as const,
    reviewTarget: { path: targetPath, head: targetHead },
  };
  const withReviewCandidate = <A, E, R>(
    test: (
      service: OrchestratorMcpService.OrchestratorMcpService["Service"],
      requests: Ref.Ref<ReadonlyArray<OrchestrationV2ServerCommand>>,
    ) => Effect.Effect<A, E, R>,
    options: {
      dirty?: boolean;
      unreadable?: boolean;
      unrelatedProject?: boolean;
      verdict?: string;
    } = {},
  ) =>
    Effect.gen(function* () {
      const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>(
        options.verdict === undefined
          ? []
          : [
              {
                id: NodeId.make("node:prior-target-review"),
                origin: "app_owned",
                status: "completed",
                childThreadId,
                review: {
                  part: 1,
                  round: 1,
                  head: targetHead,
                  worktree: targetPath,
                  outcome: { verdict: options.verdict },
                },
              },
            ],
      );
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      return yield* OrchestratorMcpService.OrchestratorMcpService.use((service) =>
        test(service, dispatched),
      ).pipe(
        Effect.provide(
          layerOrchestratorServiceWithGit({
            execute: ({ args }) => {
              const output = options.unreadable
                ? undefined
                : {
                    "rev-parse HEAD": targetHead,
                    "rev-parse --show-toplevel HEAD --symbolic-full-name HEAD": `${targetPath}\n${targetHead}\nHEAD`,
                    "status --porcelain --untracked-files=no": options.dirty ? " M app.ts\n" : "",
                  }[args.join(" ")];
              return Effect.succeed({
                exitCode: output === undefined ? 1 : 0,
                stdout: output ?? "",
              } as never);
            },
            resolveCommit: () =>
              Effect.succeed({
                commitSha: options.unrelatedProject ? "e".repeat(40) : targetHead,
              }),
            resolvePrimaryRemoteName: () => Effect.succeed("origin"),
            resolveDefaultBranchName: () => Effect.succeed("main"),
          }).pipe(Layer.provide(spawnDependencies({ tasks, dispatched }))),
        ),
      );
    });

  it.effect.each(["blocked", "unstated"])("permits another targeted review after $0", (verdict) =>
    withReviewCandidate((service) => service.delegateTask(scope, targetInput), { verdict }),
  );

  it.effect("rejects a provider command as a targeted review before dispatch", () =>
    withReviewCandidate((service, requests) =>
      Effect.gen(function* () {
        const reply = yield* service
          .delegateTask(scope, { ...targetInput, task: "/compact" })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(reply), "provider command should be refused");
        if (Result.isFailure(reply))
          assert.include(reply.failure.message, "command cannot be asked for a result");
        assert.lengthOf(yield* Ref.get(requests), 0);
      }),
    ),
  );

  it.effect("refuses a shared review with tracked changes at admission", () =>
    withReviewCandidate(
      (service) =>
        Effect.gen(function* () {
          const reply = yield* service.delegateTask(scope, targetInput).pipe(Effect.result);
          assert.isTrue(Result.isFailure(reply), "dirty checkout should be refused");
          if (Result.isFailure(reply))
            assert.include(reply.failure.message, "uncommitted tracked changes");
        }),
      { dirty: true },
    ),
  );

  it.effect("pins a worktree review and directs it to its own checkout", () =>
    withReviewCandidate((service, requests) =>
      Effect.gen(function* () {
        yield* service.delegateTask(scope, { ...targetInput, isolation: "worktree" });
        const [request] = yield* Ref.get(requests);
        if (request?.type !== "delegated_task.request") return assert.fail("no review dispatched");
        assert.deepInclude(request.workspaceStrategy, { type: "worktree", baseRef: targetHead });
        assert.include(request.task, "Your checkout was created at commit");
        assert.include(request.task, targetPath);
        assert.notInclude(request.task, "Use that checkout explicitly");
      }),
    ),
  );

  it.effect("refuses worktree isolation when its project lacks the target commit", () =>
    withReviewCandidate(
      (service) =>
        Effect.gen(function* () {
          const error = yield* service
            .delegateTask(scope, {
              ...targetInput,
              isolation: "worktree",
              target: { projectId: ProjectId.make("project:unrelated") },
            })
            .pipe(Effect.flip);
          assert.include(error.message, "The worktree project does not contain reviewTarget.head");
        }),
      { unrelatedProject: true },
    ),
  );

  it.effect.each([
    {
      settings: { reviewTarget: { ...targetInput.reviewTarget, path: "relative" } },
      message: "absolute checkout path",
    },
    {
      settings: { target: { environmentId: EnvironmentId.make("environment:peer") } },
      message: "on this machine",
    },
    {
      settings: { isolation: { type: "assignment", handle: "assignment" } },
      message: "shared or worktree isolation",
    },
  ] satisfies ReadonlyArray<{
    settings: Partial<OrchestratorMcpDelegateTaskInput>;
    message: string;
  }>)("validates the target configuration: $message", ({ settings, message }) =>
    withReviewCandidate((service, requests) =>
      Effect.gen(function* () {
        const error = yield* service
          .delegateTask(scope, { ...targetInput, ...settings })
          .pipe(Effect.flip);
        assert.include(error.message, message);
        assert.lengthOf(yield* Ref.get(requests), 0);
      }),
    ),
  );

  it.effect("refuses an unreadable target without launching a reviewer", () =>
    withReviewCandidate(
      (service, requests) =>
        Effect.gen(function* () {
          const error = yield* service.delegateTask(scope, targetInput).pipe(Effect.flip);
          assert.include(error.message, "Unable to read HEAD in reviewTarget.path");
          assert.lengthOf(yield* Ref.get(requests), 0);
        }),
      { unreadable: true },
    ),
  );

  it.effect.each(["clientRequestId", "scopeKey"] as const)(
    "refuses %s reuse across review targets",
    (key) =>
      withReviewCandidate((service, requests) =>
        Effect.gen(function* () {
          const input = { ...targetInput, [key]: "review-target-reuse" };
          yield* service.delegateTask(scope, input);
          const error = yield* service
            .delegateTask(scope, {
              ...input,
              reviewTarget: { path: targetPath, head: "d".repeat(40) },
            })
            .pipe(Effect.flip);
          assert.equal(error.code, "invalid_request");
          assert.include(error.message, key);
          assert.lengthOf(yield* Ref.get(requests), 1);
        }),
      ),
  );

  it.effect("an unchanged commit is not compared with a review in another project", () =>
    Effect.gen(function* () {
      const head = "a".repeat(40);
      const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([
        {
          id: NodeId.make("node:answered-review"),
          origin: "app_owned",
          status: "completed",
          childThreadId,
          review: { part: 1, round: 1, head },
        },
      ]);
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const review = { task: "Review it.", mode: "async" as const, role: "review" as const };
        assert.equal(
          (yield* service.delegateTask(scope, review).pipe(Effect.flip)).code,
          "review_unchanged",
        );
        // This checkout's history says nothing about a review in another project's repository.
        yield* service.delegateTask(scope, {
          ...review,
          isolation: "worktree",
          target: { projectId: ProjectId.make("project:elsewhere") },
        });
        assert.equal((yield* Ref.get(dispatched)).length, 1);
      }).pipe(
        Effect.provide(
          layerOrchestratorServiceWithGit({
            execute: ({ args }) =>
              Effect.succeed({
                exitCode: args.join(" ") === "rev-parse HEAD" ? 0 : 1,
                stdout: head,
              } as never),
            resolvePrimaryRemoteName: () => Effect.succeed("origin"),
            resolveDefaultBranchName: () => Effect.succeed("main"),
            resolveCommit: () => Effect.succeed({ commitSha: head }),
          }).pipe(Layer.provide(spawnDependencies({ tasks, dispatched }))),
        ),
      );
    }),
  );

  it.effect("a delegation waiting behind the same work stops when its caller goes away", () =>
    Effect.gen(function* () {
      const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const dispatchStarted = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const delegate = service.delegateTask(scope, {
          task: "Fix it.",
          mode: "async",
          scopeKey: "AB#8019",
        });
        const first = yield* delegate.pipe(Effect.forkChild);
        yield* Deferred.await(dispatchStarted);
        // The first call holds the gate until the paused clock passes its dispatch delay, and
        // starting the second at once runs it until it suspends on that gate.
        const second = yield* Effect.forkChild(delegate, { startImmediately: true });
        // Only an interruptible wait lets this return before the clock moves.
        yield* Fiber.interrupt(second);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(first);
        assert.equal((yield* Ref.get(dispatched)).length, 1);
      }).pipe(
        Effect.provide(
          layerOrchestratorService.pipe(
            Layer.provide(
              spawnDependencies({
                tasks,
                dispatched,
                dispatchDelay: "1 second",
                dispatchStarted,
              }),
            ),
          ),
        ),
      );
    }),
  );

  it.effect("create_threads from a thread whose worktree was removed starts nothing", () =>
    Effect.gen(function* () {
      const worktreePath = "/repos/app-worktrees/shipped";
      const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const failed = yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.createThreads(scope, { threads: [{}, {}] }).pipe(Effect.flip);
      }).pipe(
        Effect.provide(
          layerOrchestratorServiceWithGit({
            listWorktreePaths: () => Effect.succeed(["/repos/app"]),
          }).pipe(
            Layer.provide(
              spawnDependencies({ tasks, dispatched, parentWorktreePath: worktreePath }),
            ),
          ),
        ),
      );
      assert.equal(failed.code, "invalid_request");
      assert.include(failed.message, worktreePath);
      assert.equal((yield* Ref.get(dispatched)).length, 0);
    }),
  );

  it.effect.each([
    { isolation: "shared", listed: false },
    { isolation: "worktree", listed: false },
    { isolation: "shared", listed: true },
  ] as const)(
    "a delegation from a $isolation parent whose worktree is listed=$listed",
    ({ isolation, listed }) =>
      Effect.gen(function* () {
        const worktreePath = "/repos/app-worktrees/shipped";
        const tasks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const result = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service
            .delegateTask(scope, { task: "Fix it.", mode: "async", isolation })
            .pipe(Effect.result);
        }).pipe(
          Effect.provide(
            layerOrchestratorServiceWithGit({
              listWorktreePaths: () =>
                Effect.succeed(listed ? ["/repos/app", worktreePath] : ["/repos/app"]),
            }).pipe(
              Layer.provide(
                spawnDependencies({ tasks, dispatched, parentWorktreePath: worktreePath }),
              ),
            ),
          ),
        );
        if (listed) {
          assert.isTrue(Result.isSuccess(result));
          assert.equal((yield* Ref.get(dispatched)).length, 1);
          return;
        }
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.equal(result.failure.code, "invalid_request");
          assert.include(result.failure.message, worktreePath);
        }
        assert.equal((yield* Ref.get(dispatched)).length, 0);
      }),
  );

  it.live.each([
    { name: "parent instance", parentEnabled: true, model: "gpt-5.4" },
    { name: "alternate instance", parentEnabled: false, model: "gpt-5.5" },
  ])(
    "replays accepted creation on the $name without authorizing new disabled work",
    ({ parentEnabled, model }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const altInstanceId = ProviderInstanceId.make("codex-alt");
          const driver = ProviderDriverKind.make("codex");
          const cwd = yield* checkpointWorkspace("mcp-create-retry");
          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(
            [codexInstanceId, altInstanceId].map((instanceId) => ({
              instanceId,
              driver,
              getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
              planSelectionTransition: () =>
                Effect.succeed({ type: "apply_on_next_turn" as const }),
              openSession: () =>
                Effect.die("These tests exercise committed commands before provider execution."),
            })),
          );
          const registered = yield* Ref.make<ReadonlyArray<ServerProvider>>([
            providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" }),
            providerSnapshot({ instanceId: altInstanceId, driver, model: "gpt-5.5" }),
          ]);
          const limit = yield* Ref.make<AccountRouting.LaunchLimit | null>(null);
          const failover = yield* Ref.make(false);
          const layerDatabase = SqlitePersistence.layerMemory;
          const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
            { name: "mcp-create-retry", runtimePolicyOverride: { cwd } },
            layerRegistry,
            { databaseLayer: layerDatabase, runEffectWorker: false },
          );
          const layerSettings = ServerSettings.layerTest({
            providerInstances: {
              [codexInstanceId]: { driver: "codex", enabled: true },
              [altInstanceId]: { driver: "codex", enabled: true },
            },
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [codexInstanceId]: { enabled: parentEnabled } } },
            },
          });
          const layerThreads = ThreadManagementService.layer.pipe(
            Layer.provideMerge(layerOrchestrator),
            Layer.provide(
              LegacyV1ThreadImporter.layer.pipe(
                Layer.provide(layerOrchestrator),
                Layer.provide(layerDatabase),
              ),
            ),
            Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
            Layer.provideMerge(layerSettings),
          );
          const layerTest = layerOrchestratorService.pipe(
            Layer.provideMerge(layerThreads),
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                layerRegistry,
                layerSettings,
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: Ref.get(registered),
                  refreshInstance: () => Ref.get(registered),
                }),
                Layer.mock(ProjectService.ProjectService)({
                  getById: (id) =>
                    Effect.succeedSome({ id, title: "Repo", workspaceRoot: cwd } as never),
                }),
                Layer.mock(SecretRequests.SecretRequests)({}),
                Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                Layer.mock(CommandRunner.CommandRunner)({}),
                Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
                Layer.mock(AccountRouting.AccountRouting)({
                  launchLimit: () => Ref.get(limit),
                  route: ({ selection }) => Effect.succeed(selection),
                  failoverLaunch: (input) =>
                    Ref.get(failover).pipe(
                      Effect.map((moved) =>
                        moved
                          ? {
                              selection: { instanceId: altInstanceId, model: "gpt-5.5" },
                              failover: {
                                reason: "usageLimit" as const,
                                crossProviderFrom: input.selection.instanceId,
                              },
                            }
                          : { selection: input.selection, failover: null },
                      ),
                    ),
                  accountsWithRoom: () => Effect.succeed([]),
                }),
              ),
            ),
          );
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const settings = yield* ServerSettings.ServerSettingsService;
            yield* orchestrator.dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("parent:create"),
              threadId: parentThreadId,
              projectId,
              title: "MCP parent",
              workKey: "AB#9452",
              kind: "brainstorm",
              round: 3,
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: cwd,
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("parent:start"),
              threadId: parentThreadId,
              messageId: MessageId.make("parent:message"),
              text: "Create a thread.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            const request = {
              threads: [{ target: { driverKind: driver, model } }],
              clientRequestId: "create-retry",
              kind: "slice" as const,
            };
            const first = yield* service.createThreads(scope, request);
            const child = first.threads[0]!;
            const selection = parentEnabled
              ? { instanceId: codexInstanceId, model: "gpt-5.4" }
              : { instanceId: altInstanceId, model: "gpt-5.5" };
            assert.equal(first.threads.length, 1);
            assert.equal(child.providerInstanceId, selection.instanceId);
            assert.equal(child.model, selection.model);
            assert.deepEqual(yield* service.createThreads(scope, request), first);

            // A usage limit refuses new threads but not the replay of an accepted one.
            yield* Ref.set(limit, {
              instanceId: selection.instanceId,
              limitedUntil: "2026-11-04T06:33:00.000Z",
            });
            assert.deepEqual(yield* service.createThreads(scope, request), first);
            const limited = yield* service
              .createThreads(scope, { ...request, clientRequestId: "limited" })
              .pipe(Effect.flip);
            assert.equal(limited.code, "provider_unavailable");
            assert.match(limited.message, /^Thread 1: .*2026-11-04T06:33:00.000Z/);
            yield* Ref.set(limit, null);

            // The creation receipt exists, but this prompt has not been accepted yet.
            const withPrompt = {
              ...request,
              threads: [{ ...request.threads[0]!, prompt: "Start work." }],
            };
            const started = yield* service.createThreads(scope, withPrompt);
            assert.equal(started.threads[0]?.threadId, child.threadId);
            const before = yield* orchestrator.getThreadProjection(child.threadId);
            assert.equal(before.thread.workKey, "AB#9452");
            assert.equal(before.thread.kind, "slice");
            assert.isUndefined(before.thread.round);
            assert.deepEqual(before.runs[0]?.modelSelection, selection);
            assert.equal(before.messages.length, 1);
            // The created chat names the chat whose agent created it.
            assert.deepEqual(before.thread.launchedFrom, { threadId: parentThreadId });

            // Routing moves a fresh run off a limited account; the call reports the one it runs on.
            yield* Ref.set(failover, true);
            const moved = yield* service.createThreads(scope, {
              ...withPrompt,
              clientRequestId: "failover",
            });
            yield* Ref.set(failover, false);
            assert.equal(moved.threads[0]?.providerInstanceId, altInstanceId);
            assert.equal(moved.threads[0]?.model, "gpt-5.5");
            // A replay still reports that run after the user starts another on a different model.
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("moved:later"),
              threadId: moved.threads[0]!.threadId,
              messageId: MessageId.make("moved:later"),
              text: "Then this.",
              attachments: [],
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
              dispatchMode: { type: "queue_after_active" },
            });
            assert.deepEqual(
              yield* service.createThreads(scope, { ...withPrompt, clientRequestId: "failover" }),
              moved,
            );
            const empty = yield* service.createThreads(scope, {
              ...request,
              clientRequestId: "empty",
            });

            // The user raised this thread above the caller after its creation.
            const raised = yield* service.createThreads(scope, {
              ...request,
              clientRequestId: "raised",
            });
            const raisedThreadId = raised.threads[0]!.threadId;
            yield* orchestrator.dispatch({
              type: "thread.runtime-mode.set",
              commandId: CommandId.make("user-raise"),
              threadId: raisedThreadId,
              runtimeMode: "full-access",
            });
            const raisedError = yield* service
              .createThreads(scope, { ...withPrompt, clientRequestId: "raised" })
              .pipe(Effect.flip);
            assert.equal(raisedError.code, "runtime_mode_escalation_denied");
            const unprompted = yield* orchestrator.getThreadProjection(raisedThreadId);
            assert.equal(unprompted.messages.length, 0);
            assert.equal(unprompted.runs.length, 0);

            yield* settings.updateSettings({
              projectSettingsOverrides: {
                [projectId]: {
                  providerInstances: {
                    [codexInstanceId]: { enabled: false },
                    [altInstanceId]: { enabled: false },
                  },
                },
              },
            });
            assert.deepEqual(yield* service.createThreads(scope, withPrompt), started);
            const after = yield* orchestrator.getThreadProjection(child.threadId);
            assert.deepEqual(after.thread.modelSelection, selection);
            assert.deepEqual(after.runs, before.runs);
            assert.deepEqual(after.messages, before.messages);

            // A retry of an accepted entry does not depend on the provider still being registered.
            yield* Ref.set(registered, []);
            assert.deepEqual(yield* service.createThreads(scope, withPrompt), started);

            const freshError = yield* service
              .createThreads(scope, {
                ...request,
                clientRequestId: "fresh",
              })
              .pipe(Effect.flip);
            assert.equal(freshError.code, "provider_unavailable");
            const promptError = yield* service
              .createThreads(scope, {
                ...withPrompt,
                clientRequestId: "empty",
              })
              .pipe(Effect.flip);
            assert.equal(promptError.code, "invalid_request");
            assert.include(promptError.message, "disabled");
            const untouched = yield* orchestrator.getThreadProjection(empty.threads[0]!.threadId);
            assert.equal(untouched.messages.length, 0);
            assert.equal(untouched.runs.length, 0);
          }).pipe(Effect.provide(layerTest));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect.each(["local", "remote"] as const)(
    "a blocking %s delegation cancelled mid-wait wakes its parent like an async task",
    (placement) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          {
            instanceId: codexInstanceId,
            driver,
            getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
            openSession: () => Effect.die("The child never starts: the effect worker is off."),
          },
        ]);
        const layerDatabase = SqlitePersistence.layerMemory;
        const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
          { name: "mcp-wait-cancelled" },
          layerRegistry,
          { databaseLayer: layerDatabase, runEffectWorker: false },
        );
        const layerSettings = ServerSettings.layerTest({
          providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
        });
        const layerThreads = ThreadManagementService.layer.pipe(
          Layer.provideMerge(layerOrchestrator),
          Layer.provide(
            LegacyV1ThreadImporter.layer.pipe(
              Layer.provide(layerOrchestrator),
              Layer.provide(layerDatabase),
            ),
          ),
          Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
          Layer.provideMerge(layerSettings),
        );
        const waiting = yield* Deferred.make<void>();
        const layerWatchedThreads = Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagementService.ThreadManagementService;
            return {
              ...threads,
              streamStoredEventsFrom: (input) =>
                Stream.unwrap(
                  Deferred.succeed(waiting, undefined).pipe(
                    Effect.as(threads.streamStoredEventsFrom(input)),
                  ),
                ),
            } satisfies ThreadManagementService.ThreadManagementService["Service"];
          }),
        ).pipe(Layer.provideMerge(layerThreads));
        const remoteChild = {
          environmentId: EnvironmentId.make("environment:mcp-providers-box"),
          threadId: ThreadId.make("thread:mcp-providers-on-the-box"),
          label: "Box",
        };
        // Records the task as the real delegation does once the linked environment launched it.
        const layerRemoteDelegation = Layer.unwrap(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            return Layer.mock(RemoteDelegation.RemoteDelegation)({
              delegate: (_scope, anchor, input) =>
                Effect.gen(function* () {
                  yield* orchestrator.dispatch({
                    type: "delegated_task.remote.request",
                    commandId: CommandId.make("command:remote-delegate:wait-cancelled"),
                    parentThreadId,
                    parentRunId: anchor.runId,
                    parentNodeId: anchor.nodeId,
                    task: input.task,
                    driver: ProviderDriverKind.make("remote"),
                    modelSelection: anchor.thread.modelSelection,
                    remoteChild,
                    completionWake: "settled_only",
                  });
                  const parent = yield* orchestrator.getThreadProjection(parentThreadId);
                  return { taskId: parent.subagents[0]!.id };
                }).pipe(Effect.orDie),
              runStatus: () => Effect.succeed(null),
            });
          }),
        ).pipe(Layer.provide(layerWatchedThreads));
        const layerTest = layerOrchestratorService.pipe(
          Layer.provideMerge(layerWatchedThreads),
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              layerRegistry,
              layerSettings,
              providerRegistryLayer([
                providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" }),
              ]),
              Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              layerRemoteDelegation,
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "MCP parent",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("parent:message"),
            text: "Delegate a review and wait for it.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const call = yield* service
            .delegateTask(scope, {
              task: "Review the change.",
              ...(placement === "remote"
                ? { target: { environmentId: remoteChild.environmentId } }
                : {}),
              mode: "wait",
              clientRequestId: "delegate-wait-cancelled",
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(waiting);
          // A steered Claude parent cancels the tools/call, which interrupts this fiber.
          yield* Fiber.interrupt(call);
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);
          const task = parent.subagents.find((subagent) => subagent.origin === "app_owned");
          assert.equal(task?.status, "running");
          assert.equal(
            task?.completionWake,
            "always",
            "a cancelled blocking delegation left the task settled_only, so its result never reaches the still-live parent run",
          );
        }).pipe(Effect.provide(layerTest));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "inherits an available parent instance for driver-only targets and otherwise selects a healthy peer",
    () =>
      Effect.gen(function* () {
        const codexAltInstanceId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const parentModelSelection = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        } as const;
        const task = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver,
          providerInstanceId: codexInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: "gpt-5.4",
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        const cases = [
          {
            name: "healthy-inherited",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "unavailable-inherited-falls-back-to-healthy-peer",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
          {
            name: "no-available-peer",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "cross-driver-no-available-candidate",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: claudeDriver,
          },
          {
            name: "explicit-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "inherited-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-disabled-without-adapter",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-healthy",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
          {
            name: "untargeted-healthy",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            target: undefined,
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "explicit-model",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: true,
            target: { model: parentModelSelection.model },
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "explicit-options",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: true,
            target: { options: parentModelSelection.options },
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "driver-only-rechecks-not-installed",
            inheritedEnabled: true,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "inherited-needs-mcp-sign-in",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
          {
            name: "inherited-on-prepaid-credits",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
        ] as const;

        for (const testCase of cases) {
          const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
          let delegated = false;
          // The last check ran while an update had the CLI moved aside.
          let installed = testCase.name !== "driver-only-rechecks-not-installed";
          const snapshots = (): ReadonlyArray<ServerProvider> => [
            {
              ...providerSnapshot({
                instanceId: codexInstanceId,
                driver,
                model: "gpt-5.4",
                modelCapabilities: delegationCodexCapabilities,
                enabled: testCase.inheritedEnabled,
              }),
              ...(installed ? {} : { installed: false, status: "error" as const }),
            },
            providerSnapshot({
              instanceId: codexAltInstanceId,
              driver: testCase.candidateDriver,
              model: "codex-alt-model",
              enabled: testCase.peerEnabled,
            }),
          ];
          const layerDependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadEventSequence: () => Effect.succeed(0),
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parentProjection(delegated ? [task] : [], parentModelSelection)
                    : childProjection,
                ),
              dispatch: (command) =>
                Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      delegated = true;
                    }),
                  ),
                  Effect.as({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: null,
                        event: { type: "subagent.updated", payload: task },
                      },
                    ],
                  } as never),
                ),
            }),
            Layer.mock(AccountRouting.AccountRouting)({
              launchLimit: () => Effect.succeed(null),
              failoverLaunch: (input) =>
                Effect.sync(() => {
                  assert.equal(testCase.name, "untargeted-healthy");
                  assert.isFalse(input.discoverMcpSignIns);
                  return { selection: input.selection, failover: null };
                }),
              accountsWithRoom: () =>
                Effect.succeed([
                  ...(testCase.peerEnabled
                    ? [
                        {
                          instanceId: codexAltInstanceId,
                          model: "codex-alt-model",
                          mcpSignInsNeeded: [],
                          onCredits: false,
                        },
                      ]
                    : []),
                  ...(testCase.inheritedEnabled
                    ? [
                        {
                          instanceId: codexInstanceId,
                          model: "gpt-5.4",
                          mcpSignInsNeeded:
                            testCase.name === "inherited-needs-mcp-sign-in" ? ["threadpage"] : [],
                          onCredits: testCase.name === "inherited-on-prepaid-credits",
                        },
                      ]
                    : []),
                ]),
            }),
            ServerSettings.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.sync(snapshots),
              refreshInstance: () =>
                Effect.sync(() => {
                  installed = true;
                  return snapshots();
                }),
              refreshWorkspaceSnapshot: () => Effect.sync(snapshots),
            }),
            adapterRegistryLayer(
              testCase.name === "explicit-disabled-without-adapter"
                ? [codexAltInstanceId]
                : [codexInstanceId, codexAltInstanceId],
            ),
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) =>
                Effect.succeedSome({
                  id,
                  title: "Agent config",
                  workspaceRoot: "/repos/agent-config",
                } as never),
              workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(CommandRunner.CommandRunner)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const target =
              "target" in testCase
                ? testCase.target
                : testCase.name === "inherited-unavailable"
                  ? undefined
                  : testCase.explicit
                    ? ({
                        providerInstanceId:
                          testCase.selectedInstanceId === null
                            ? codexInstanceId
                            : testCase.selectedInstanceId,
                      } as const)
                    : ({ driverKind: testCase.candidateDriver } as const);
            if (testCase.selectedInstanceId === null) {
              const error = yield* service
                .delegateTask(scope, {
                  task: "Summarize the diff.",
                  target,
                  mode: "async",
                  clientRequestId: `delegate-select-${testCase.name}`,
                })
                .pipe(Effect.flip);
              assert.equal(error.code, "provider_unavailable", testCase.name);
              if (
                testCase.name === "explicit-unavailable" ||
                testCase.name === "inherited-unavailable" ||
                testCase.name === "explicit-disabled-without-adapter"
              ) {
                const expectedMessage =
                  `Provider ${codexInstanceId} cannot run a child task: ` +
                  (testCase.name === "explicit-disabled-without-adapter"
                    ? "No V2 provider adapter is registered. "
                    : "") +
                  "Provider instance is disabled.";
                assert.equal(error.message, expectedMessage);
                const threadError = yield* service
                  .createThreads(scope, {
                    threads: [{ prompt: "Summarize the diff.", target }],
                    clientRequestId: `disabled-threads-${testCase.name}`,
                  })
                  .pipe(Effect.flip);
                assert.equal(threadError.code, "provider_unavailable");
                assert.equal(threadError.message, expectedMessage);
              }
              if (testCase.name === "cross-driver-no-available-candidate") {
                assert.isTrue(error.message.includes("driver claudeAgent"), testCase.name);
                const threadError = yield* service
                  .createThreads(scope, {
                    threads: [{ prompt: "Summarize the diff.", target }],
                    clientRequestId: `delegate-threads-${testCase.name}`,
                  })
                  .pipe(Effect.flip);
                assert.equal(
                  threadError.code,
                  "provider_unavailable",
                  `${testCase.name}-createThreads`,
                );
                assert.isTrue(
                  threadError.message.includes("driver claudeAgent"),
                  `${testCase.name}-createThreads`,
                );
              }
              assert.deepEqual(yield* Ref.get(dispatched), [], testCase.name);
              return;
            }
            const result = yield* service.delegateTask(scope, {
              task: "Summarize the diff.",
              target,
              mode: "async",
              clientRequestId: `delegate-select-${testCase.name}`,
            });
            assert.equal(result.status, "running", testCase.name);
            const commands = yield* Ref.get(dispatched);
            assert.equal(commands.length, 1, testCase.name);
            const request = commands[0] as {
              type: string;
              modelSelection: {
                instanceId: string;
                model: string;
                options?: ReadonlyArray<{ id: string; value: unknown }>;
              };
            };
            assert.equal(request.type, "delegated_task.request", testCase.name);
            assert.equal(
              request.modelSelection.instanceId,
              testCase.selectedInstanceId,
              testCase.name,
            );
            if (testCase.name === "healthy-inherited") {
              assert.deepEqual(request.modelSelection, parentModelSelection, testCase.name);
              const elsewhere = ProjectId.make("project:elsewhere");
              const shared = yield* service
                .delegateTask(scope, {
                  task: "Change the other repository.",
                  target: { projectId: elsewhere },
                  clientRequestId: "delegate-foreign-shared",
                })
                .pipe(Effect.flip);
              assert.equal(shared.code, "invalid_request");
              assert.include(shared.message, 'isolation "worktree"');
              assert.equal((yield* Ref.get(dispatched)).length, 1);
              yield* service.delegateTask(scope, {
                task: "Change the other repository.",
                target: { projectId: elsewhere },
                isolation: "worktree",
                clientRequestId: "delegate-foreign-worktree",
              });
              const foreign = (yield* Ref.get(dispatched))[1] as {
                projectId?: string;
                workspaceStrategy?: unknown;
              };
              assert.equal(foreign.projectId, elsewhere);
              assert.deepEqual(foreign.workspaceStrategy, {
                type: "worktree",
                baseRef: "main",
                startFromOrigin: true,
              });
            } else if (testCase.selectedInstanceId === codexInstanceId) {
              assert.deepEqual(request.modelSelection, parentModelSelection, testCase.name);
            } else {
              assert.equal(request.modelSelection.model, "codex-alt-model", testCase.name);
            }
          }).pipe(
            Effect.provide(
              layerOrchestratorServiceWithGit({
                resolvePrimaryRemoteName: () =>
                  Effect.fail(
                    new GitCommandError({
                      operation: "GitVcsDriver.test",
                      command: "git",
                      cwd: "/repos/agent-config",
                      detail: "No git remote is configured.",
                    }),
                  ),
                resolveCommit: ({ revision }) =>
                  revision === "refs/heads/main"
                    ? Effect.succeed({ commitSha: "abc123" })
                    : Effect.fail(
                        new GitCommandError({
                          operation: "GitVcsDriver.test",
                          command: "git",
                          cwd: "/repos/agent-config",
                          detail: "Needed a single revision",
                        }),
                      ),
              }).pipe(Layer.provide(layerDependencies)),
            ),
          );
        }
      }),
  );

  describe("scheduled tasks at modes above the caller's", () => {
    const projectId = ProjectId.make("project:scheduled");
    const boundThreadId = ThreadId.make("thread:scheduled-bound");
    const task = (overrides: Partial<ScheduledTask>): ScheduledTask => ({
      id: ScheduledTaskId.make("scheduled-task:webhook"),
      title: "On push",
      prompt: "Do {{body.instruction}}",
      enabled: true,
      schedule: { type: "webhook", signature: null },
      projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
      webhook: {
        path: "/hooks/scheduled-task/secret",
        url: "https://t3.example/hooks/secret",
        hasSecret: false,
      },
      ...overrides,
    });
    const supervisedClient: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:scheduled"),
      requestNamespace: "client:scheduled",
      thread: undefined,
      client: {
        sessionId: "scheduled",
        label: "Claude Code",
        access: "approval-required",
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const service = (
      tasks: ReadonlyArray<ScheduledTask>,
      boundThread: OrchestrationV2ThreadShell | null,
      upserted: Ref.Ref<number>,
      saved: ScheduledTask = tasks[0]!,
      /** Stores each keyed create under the id its key derives, as the real service does. */
      created?: Ref.Ref<ReadonlyArray<ScheduledTask>>,
    ) =>
      OrchestratorMcpService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(MemoryAdmission.layerTest(), Layer.mock(PeerLinks.PeerLinks)({})),
        ),
        Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
        Layer.provide(
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            resolvePrimaryRemoteName: () => Effect.succeed("origin"),
            resolveDefaultBranchName: () => Effect.succeed("main"),
            resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadEventSequence: () => Effect.succeed(0),
              getThreadShell: (threadId) =>
                Effect.succeed(threadId === boundThreadId ? boundThread : null),
            }),
            ServerSettings.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([]),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) =>
                Effect.succeedSome({
                  id,
                  workspaceRoot: "/repo/scheduled",
                  defaultModelSelection: saved.modelSelection,
                } as Project),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(CommandRunner.CommandRunner)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({
              liveRuns: () => Effect.succeed(null),
              recentRunCounts: () => Effect.succeed(new Map()),
              memoryStarvation: Effect.succeed(null),
              list: () =>
                created === undefined
                  ? Effect.succeed({ tasks })
                  : Ref.get(created).pipe(Effect.map((stored) => ({ tasks: stored }))),
              upsert: (input) =>
                Ref.update(upserted, (count) => count + 1).pipe(
                  Effect.andThen(
                    created === undefined || input.commandId === undefined
                      ? Effect.void
                      : Ref.set(created, [
                          {
                            ...saved,
                            id: ScheduledTaskService.scheduledTaskIdForCommand(input.commandId),
                          },
                        ]),
                  ),
                  Effect.as({ task: saved }),
                ),
            }),
          ),
        ),
      );

    it.effect("lists a webhook task without its URL to a caller that may run it", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const listed = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) => mcp.listScheduledTasks(supervisedClient, { projectId })),
          Effect.provide(service([task({})], null, upserted)),
        );
        assert.deepEqual(
          listed.tasks.map((summary) => [summary.webhookUrl, summary.webhookSignature]),
          [[undefined, "none"]],
        );
      }),
    );

    it.effect("hides a webhook URL from a thread whose turn has ended", () =>
      Effect.gen(function* () {
        const callerId = ThreadId.make("thread:scheduled-ended");
        const shell = liveThreadShell(callerId, { activeRunId: null });
        const listed = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.listScheduledTasks(
              {
                ...supervisedClient,
                requestNamespace: "provider:scheduled-ended",
                thread: {
                  threadId: callerId,
                  providerSessionId: "provider:scheduled-ended",
                  providerInstanceId: shell.providerInstanceId,
                },
                client: undefined,
              },
              { projectId },
            ),
          ),
          Effect.provide(
            layerOrchestratorService.pipe(
              Layer.provide(
                Layer.mergeAll(
                  NodeServices.layer,
                  Layer.mock(ThreadManagementService.ThreadManagementService)({
                    getThreadEventSequence: () => Effect.succeed(0),
                    getThreadShell: () => Effect.succeed(null),
                    getThreadRecords: () => Effect.succeed(idleThreadProjection(shell)),
                  }),
                  ServerSettings.layerTest(),
                  Layer.mock(ProviderRegistry.ProviderRegistry)({
                    getProviders: Effect.succeed([]),
                  }),
                  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                    list: () => Effect.succeed([]),
                  }),
                  Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
                  Layer.mock(SecretRequests.SecretRequests)({}),
                  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                  Layer.mock(CommandRunner.CommandRunner)({}),
                  Layer.mock(ScheduledTaskService.ScheduledTaskService)({
                    liveRuns: () => Effect.succeed(null),
                    recentRunCounts: () => Effect.succeed(new Map()),
                    memoryStarvation: Effect.succeed(null),
                    list: () => Effect.succeed({ tasks: [task({})] }),
                  }),
                ),
              ),
            ),
          ),
        );
        assert.equal(listed.tasks[0]?.webhookUrl, undefined);
      }),
    );

    it.effect("never shows a read-only client a webhook URL", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const listed = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.listScheduledTasks(
              {
                ...supervisedClient,
                client: { sessionId: "scheduled", label: "Claude Code", access: "read-only" },
              },
              { projectId },
            ),
          ),
          Effect.provide(service([task({})], null, upserted)),
        );
        assert.deepEqual(
          listed.tasks.map((summary) => [summary.webhookUrl, summary.webhookSignature]),
          [[undefined, "none"]],
        );
      }),
    );

    it.effect("lists only the named task within the requested project", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const first = task({});
        const second = task({ id: ScheduledTaskId.make("scheduled-task:second") });
        const elsewhere = task({
          id: ScheduledTaskId.make("scheduled-task:elsewhere"),
          projectId: ProjectId.make("project:elsewhere"),
        });
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service([first, second, elsewhere], null, upserted)),
        );
        const ids = (input: OrchestratorMcpListScheduledTasksInput) =>
          mcp
            .listScheduledTasks(supervisedClient, input)
            .pipe(Effect.map(({ tasks }) => tasks.map((summary) => summary.scheduledTaskId)));
        assert.deepEqual(yield* ids({ scheduledTaskId: second.id }), [second.id]);
        assert.deepEqual(yield* ids({ projectId, scheduledTaskId: elsewhere.id }), []);
      }),
    );

    it.effect("returns a webhook URL when creating a task, not when updating it", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const hook = task({});
        const timer = task({
          schedule: { type: "interval", everyMs: 3_600_000 },
          webhook: undefined,
        });
        const created = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.scheduleTask(supervisedClient, {
              projectId,
              prompt: hook.prompt,
              schedule: { type: "webhook" },
            }),
          ),
          Effect.provide(service([hook], null, upserted)),
        );
        assert.equal(created.webhookUrl, "https://t3.example/hooks/secret");
        const converted = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.updateScheduledTask(supervisedClient, {
              scheduledTaskId: timer.id,
              schedule: { type: "webhook" },
            }),
          ),
          Effect.provide(service([timer], null, upserted, hook)),
        );
        assert.equal(converted.webhookUrl, undefined);
      }),
    );

    it.effect("checks a bound task against its thread's current modes", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const bound = task({ threadId: boundThreadId, description: "Checks the latest build." });
        const layer = service(
          [bound],
          liveThreadShell(boundThreadId, { runtimeMode: "full-access" }),
          upserted,
        );
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
        );
        const listed = yield* mcp.listScheduledTasks(supervisedClient, { projectId });
        assert.equal(listed.tasks[0]?.webhookUrl, undefined);
        assert.equal(listed.tasks[0]?.prompt, undefined);
        assert.equal(listed.tasks[0]?.description, bound.description);
        assert.equal(listed.tasks[0]?.promptHash?.length, 12);
        const withPrompt = yield* mcp.listScheduledTasks(supervisedClient, {
          projectId,
          includePrompt: true,
        });
        assert.equal(typeof withPrompt.tasks[0]?.prompt, "string");
        const one = yield* mcp.listScheduledTasks(supervisedClient, {
          scheduledTaskId: bound.id,
        });
        assert.deepStrictEqual(
          one.tasks.map((task) => [task.scheduledTaskId, task.prompt]),
          [[bound.id, bound.prompt]],
        );
        const error = yield* mcp
          .updateScheduledTask(supervisedClient, {
            scheduledTaskId: bound.id,
            prompt: "Something else",
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.equal(yield* Ref.get(upserted), 0);
      }),
    );

    it.effect("refuses a replayed create over a task the user raised", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask>>([]);
        const upserted = yield* Ref.make(0);
        const project = {
          id: projectId,
          title: "Scheduled",
          workspaceRoot: "/tmp/scheduled",
          defaultModelSelection: task({}).modelSelection,
          scripts: [],
          createdAt: "2026-10-05T00:00:00.000Z",
          updatedAt: "2026-10-05T00:00:00.000Z",
          deletedAt: null,
        } as Project;
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            OrchestratorMcpService.layer.pipe(
              Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
              Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
              Layer.provide(MemoryAdmission.layerTest()),
              // An unbound task starts in a worktree from the project's default branch.
              Layer.provide(
                Layer.mock(GitVcsDriver.GitVcsDriver)({
                  resolvePrimaryRemoteName: () => Effect.succeed("origin"),
                  resolveDefaultBranchName: () => Effect.succeed("main"),
                  resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
                }),
              ),
              Layer.provide(
                Layer.mergeAll(
                  NodeServices.layer,
                  NodeCrypto.layer,
                  Layer.mock(ThreadManagementService.ThreadManagementService)({
                    getThreadEventSequence: () => Effect.succeed(0),
                    getThreadShell: () => Effect.succeed(null),
                  }),
                  ServerSettings.layerTest(),
                  Layer.mock(ProviderRegistry.ProviderRegistry)({
                    getProviders: Effect.succeed([]),
                  }),
                  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                    list: () => Effect.succeed([]),
                  }),
                  Layer.mock(ProjectService.ProjectService)({
                    getById: () => Effect.succeedSome(project),
                  }),
                  Layer.mock(SecretRequests.SecretRequests)({}),
                  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                  Layer.mock(CommandRunner.CommandRunner)({}),
                  Layer.mock(ScheduledTaskService.ScheduledTaskService)({
                    liveRuns: () => Effect.succeed(null),
                    recentRunCounts: () => Effect.succeed(new Map()),
                    memoryStarvation: Effect.succeed(null),
                    list: () => Effect.map(Ref.get(saved), (tasks) => ({ tasks })),
                    upsert: (input) =>
                      Effect.gen(function* () {
                        yield* Ref.update(upserted, (count) => count + 1);
                        const saving = task({
                          ...(input.id === undefined ? {} : { id: input.id }),
                          ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
                          runtimeMode: input.runtimeMode,
                          interactionMode: input.interactionMode,
                          ...(input.placement === undefined ? {} : { placement: input.placement }),
                        });
                        yield* Ref.set(saved, [saving]);
                        return { task: saving };
                      }),
                  }),
                ),
              ),
            ),
          ),
        );
        const request = {
          projectId,
          prompt: "Check in",
          schedule: { type: "interval", everyMs: 3_600_000 },
          clientRequestId: "schedule-retry",
          placement: "pinned",
        } as const;
        assert.equal((yield* mcp.scheduleTask(supervisedClient, request)).placement, "pinned");
        yield* Ref.update(saved, (tasks) =>
          tasks.map((task) => ({ ...task, runtimeMode: "full-access" as const })),
        );
        const error = yield* mcp.scheduleTask(supervisedClient, request).pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.equal(yield* Ref.get(upserted), 1);
      }),
    );
    it.effect(
      "refuses to replay a creation over a task whose thread now runs above the caller",
      () =>
        Effect.gen(function* () {
          const upserted = yield* Ref.make(0);
          const created = yield* Ref.make<ReadonlyArray<ScheduledTask>>([]);
          const bound = task({ threadId: boundThreadId });
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                [bound],
                liveThreadShell(boundThreadId, { runtimeMode: "full-access" }),
                upserted,
                bound,
                created,
              ),
            ),
          );
          const create = (prompt: string) =>
            mcp.scheduleTask(supervisedClient, {
              projectId,
              prompt,
              schedule: { type: "webhook" },
              freshSession: true,
              clientRequestId: "nightly",
            });
          yield* create("Check the build");
          const error = yield* create("Something else").pipe(Effect.flip);
          assert.equal(error.code, "runtime_mode_escalation_denied");
          assert.equal(yield* Ref.get(upserted), 1);
        }),
    );
    it.effect("reports a saved task even when its bound thread cannot be read", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const bound = task({ threadId: boundThreadId });
        const lookups = yield* Ref.make(0);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            layerOrchestratorService.pipe(
              Layer.provide(
                Layer.mergeAll(
                  NodeServices.layer,
                  NodeCrypto.layer,
                  Layer.mock(ThreadManagementService.ThreadManagementService)({
                    getThreadEventSequence: () => Effect.succeed(0),
                    getThreadShell: (threadId) =>
                      Ref.getAndUpdate(lookups, (count) => count + 1).pipe(
                        Effect.flatMap((count) =>
                          count === 0
                            ? Effect.succeed(
                                liveThreadShell(threadId, { runtimeMode: "approval-required" }),
                              )
                            : Effect.fail(new OrchestratorProjectionError({ threadId })),
                        ),
                      ),
                  }),
                  ServerSettings.layerTest(),
                  Layer.mock(ProviderRegistry.ProviderRegistry)({
                    getProviders: Effect.succeed([]),
                  }),
                  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                    list: () => Effect.succeed([]),
                  }),
                  Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
                  Layer.mock(SecretRequests.SecretRequests)({}),
                  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                  Layer.mock(CommandRunner.CommandRunner)({}),
                  Layer.mock(ScheduledTaskService.ScheduledTaskService)({
                    liveRuns: () => Effect.succeed(null),
                    recentRunCounts: () => Effect.succeed(new Map()),
                    memoryStarvation: Effect.succeed(null),
                    list: () => Effect.succeed({ tasks: [bound] }),
                    upsert: () =>
                      Ref.update(upserted, (count) => count + 1).pipe(Effect.as({ task: bound })),
                  }),
                ),
              ),
            ),
          ),
        );
        const updated = yield* mcp.updateScheduledTask(supervisedClient, {
          scheduledTaskId: bound.id,
          prompt: "Something else",
        });
        assert.equal(yield* Ref.get(upserted), 1);
        assert.equal(updated.scheduledTaskId, bound.id);
        assert.equal(updated.webhookUrl, undefined);
      }),
    );
  });

  describe("the base branch of an unbound scheduled task", () => {
    const projectId = ProjectId.make("project:scheduled-base");
    const workspaceRoot = "/repo/scheduled-base";
    /** An instant as the wall-clock time here, with no offset, as a fixed time names occurrences. */
    const localTime = (instant: string) => {
      const at = DateTime.toParts(
        DateTime.makeZonedUnsafe(instant, { timeZone: DateTime.zoneMakeLocal() }),
      );
      const two = (value: number) => String(value).padStart(2, "0");
      return `${at.year}-${two(at.month)}-${two(at.day)}T${two(at.hour)}:${two(at.minute)}`;
    };
    const existing: ScheduledTask = {
      id: ScheduledTaskId.make("scheduled-task:base"),
      title: "Nightly",
      prompt: "Check the build",
      enabled: true,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    };
    const client: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:scheduled-base"),
      requestNamespace: "client:scheduled-base",
      thread: undefined,
      client: {
        sessionId: "scheduled-base",
        label: "Claude Code",
        access: "approval-required",
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const service = (
      git: Partial<GitVcsDriver.GitVcsDriver["Service"]>,
      saved: Ref.Ref<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>,
      listed: ReadonlyArray<ScheduledTask> = [existing],
      threads: Partial<ThreadManagementService.ThreadManagementService["Service"]> = {},
      tasks: Partial<ScheduledTaskService.ScheduledTaskService["Service"]> = {},
      providers: ReadonlyArray<ServerProvider> = [],
      linked: ReadonlyArray<EnvironmentId> = [],
      inputs?: Ref.Ref<ReadonlyArray<ScheduledTaskUpsertInput>>,
      defaults: {
        readonly project: ScheduledTask["modelSelection"] | null;
        readonly environment?: ScheduledTask["modelSelection"];
      } = { project: existing.modelSelection },
    ) =>
      OrchestratorMcpService.layer.pipe(
        Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
        Layer.provide(
          Layer.mock(PeerLinks.PeerLinks)({
            listStored: Effect.succeed(linked.map((environmentId) => ({ environmentId }) as never)),
          }),
        ),
        Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)(git)),
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadEventSequence: () => Effect.succeed(0),
              getThreadShell: () => Effect.succeed(null),
              ...threads,
            }),
            ServerSettings.layerTest(
              defaults.environment === undefined
                ? {}
                : { defaultModelSelection: defaults.environment },
            ),
            MemoryAdmission.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(providers),
            }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([]),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: projectId,
                  workspaceRoot,
                  defaultModelSelection: defaults.project,
                } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(CommandRunner.CommandRunner)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({
              liveRuns: () => Effect.succeed(null),
              recentRunCounts: () => Effect.succeed(new Map()),
              memoryStarvation: Effect.succeed(null),
              list: () => Effect.succeed({ tasks: listed }),
              upsert: (input) =>
                Ref.update(saved, (strategies) => [...strategies, input.workspaceStrategy]).pipe(
                  Effect.andThen(
                    inputs === undefined
                      ? Effect.void
                      : Ref.update(inputs, (all) => [...all, input]),
                  ),
                  Effect.as({ task: listed[0] ?? existing }),
                ),
              ...tasks,
            }),
          ),
        ),
      );
    const masterRepository: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: (cwd, remoteName) =>
        Effect.succeed(cwd === workspaceRoot && remoteName === "origin" ? "master" : null),
      resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
    };
    const schedule = { type: "interval", everyMs: 3_600_000 } as const;

    it.effect(
      "updates a scheduled task's own model and restores the default without overwriting it",
      () =>
        Effect.gen(function* () {
          const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
          const own = existing.modelSelection;
          const defaultModel = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-default",
          };
          const selected = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-explicit",
            options: [{ id: "reasoningEffort", value: "high" }],
            quotaAwareAuto: true,
          };
          const stored = yield* Ref.make<ScheduledTask>({ ...existing, followsDefaultModel: true });
          const effective = (task: ScheduledTask) =>
            task.followsDefaultModel ? { ...task, modelSelection: defaultModel } : task;
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                masterRepository,
                saved,
                [],
                {},
                {
                  list: (options) =>
                    Ref.get(stored).pipe(
                      Effect.map((task) => ({
                        tasks: [options?.resolveModels === false ? task : effective(task)],
                      })),
                    ),
                  upsert: (input) =>
                    Ref.updateAndGet(stored, (task) => ({
                      ...task,
                      title: input.title,
                      modelSelection: input.modelSelection,
                      followsDefaultModel: input.followsDefaultModel ?? task.followsDefaultModel,
                    })).pipe(Effect.map((task) => ({ task: effective(task) }))),
                },
                [
                  {
                    instanceId: selected.instanceId,
                    driver: ProviderDriverKind.make("codex"),
                    enabled: true,
                    installed: true,
                    status: "ready",
                    version: null,
                    auth: { status: "authenticated" },
                    checkedAt: "2026-11-08T00:00:00Z",
                    models: [selected.model, own.model].map((slug) => ({
                      slug,
                      name: slug,
                      isCustom: false,
                      capabilities: null,
                    })),
                    slashCommands: [],
                    skills: [],
                  },
                ],
              ),
            ),
          );
          yield* mcp.updateScheduledTask(client, {
            scheduledTaskId: existing.id,
            title: "Renamed",
          });
          assert.deepEqual((yield* Ref.get(stored)).modelSelection, own);
          assert.equal((yield* Ref.get(stored)).followsDefaultModel, true);
          const changed = yield* mcp.updateScheduledTask(client, {
            scheduledTaskId: existing.id,
            modelSelection: selected,
          });
          assert.deepEqual(changed.modelSelection, selected);
          assert.equal(changed.followsDefaultModel, false);
          const restored = yield* mcp.updateScheduledTask(client, {
            scheduledTaskId: existing.id,
            followsDefaultModel: true,
          });
          assert.deepEqual(restored.modelSelection, defaultModel);
          assert.equal(restored.followsDefaultModel, true);
          assert.deepEqual((yield* Ref.get(stored)).modelSelection, selected);
          const listed = yield* mcp.listScheduledTasks(client, {});
          assert.deepEqual(listed.tasks[0]?.modelSelection, defaultModel);
          const retained = yield* mcp
            .updateScheduledTask(client, {
              scheduledTaskId: existing.id,
              modelSelection: own,
              followsDefaultModel: true,
            })
            .pipe(Effect.flip);
          const conflictingCreate = yield* mcp
            .scheduleTask(client, {
              projectId,
              prompt: "Run checks",
              schedule,
              modelSelection: own,
              followsDefaultModel: true,
            })
            .pipe(Effect.flip);
          assert.equal(conflictingCreate.code, "invalid_request");
          assert.include(conflictingCreate.message, "followsDefaultModel");
          assert.equal(retained.code, "invalid_request");
          assert.include(retained.message, "followsDefaultModel");
          assert.deepEqual((yield* Ref.get(stored)).modelSelection, selected);
        }),
    );

    it.effect("lists the tasks when the memory refusal notice cannot be read", () =>
      Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              [existing],
              {},
              {
                memoryStarvation: Effect.fail(
                  new ScheduledTaskError({ message: "Could not read scheduled task runs." }),
                ),
              },
            ),
          ),
        );
        const listed = yield* mcp.listScheduledTasks(client, {});
        assert.deepEqual(
          [listed.tasks.map((task) => task.scheduledTaskId), listed.memoryStarvation],
          [[existing.id], undefined],
        );
      }),
    );

    it.effect("a change names the chat that made it, or the client outside a chat", () =>
      Effect.gen(function* () {
        const at = "2026-11-13T19:41:29.000Z";
        const callerId = ThreadId.make("thread:scheduled-author");
        const caller = idleThreadProjection({ ...liveThreadShell(callerId), projectId });
        const stored = yield* Ref.make<ScheduledTask>(existing);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              [],
              { getThreadRecords: () => Effect.succeed(caller) },
              {
                list: () => Ref.get(stored).pipe(Effect.map((task) => ({ tasks: [task] }))),
                upsert: (input, by) =>
                  Ref.updateAndGet(stored, (task) => ({
                    ...task,
                    enabled: input.enabled,
                    changedBy: { ...by, at },
                  })).pipe(Effect.map((task) => ({ task }))),
              },
            ),
          ),
        );
        const author = Effect.map(
          mcp.listScheduledTasks(client, {}),
          (listed) => listed.tasks[0]?.changedBy,
        );
        assert.equal(yield* author, undefined);

        yield* mcp.updateScheduledTask(client, { scheduledTaskId: existing.id, enabled: false });
        assert.deepEqual(yield* author, {
          kind: "mcp",
          threadId: null,
          client: "Claude Code",
          at,
        });

        const fromChat: McpInvocationScope = {
          ...client,
          thread: {
            threadId: callerId,
            providerSessionId: "provider:scheduled-author",
            providerInstanceId: caller.thread.providerInstanceId,
          },
          client: undefined,
        };
        yield* mcp.updateScheduledTask(fromChat, { scheduledTaskId: existing.id, enabled: true });
        assert.deepEqual(yield* author, { kind: "mcp", threadId: callerId, at });
      }),
    );

    it.effect.each(
      [
        { model: "gpt-5", options: [], code: "model_unavailable", catalog: "missing" },
        { model: "gpt-5", options: [], code: "model_unavailable", catalog: "empty" },
        { model: "typo", options: [], code: "model_unavailable" },
        { model: "gpt-5", options: [{ id: "effort", value: "invalid" }], code: "invalid_request" },
        { model: "gpt-5", options: [{ id: "bogus", value: "high" }], code: "invalid_request" },
        {
          model: "gpt-5",
          options: [
            { id: "effort", value: "high" },
            { id: "effort", value: "high" },
          ],
          code: "invalid_request",
        },
      ].flatMap((row) =>
        ["create", "update"].flatMap((operation) =>
          ["model", "fallback"].flatMap((field) =>
            // A fallback on an account this machine lacks is the machine's that has it to check.
            field === "fallback" && row.catalog !== undefined ? [] : [{ ...row, operation, field }],
          ),
        ),
      ),
    )(
      "refuses $operation of an unverifiable scheduled $field: $catalog $model $options",
      ({ model, options, code, catalog, operation, field }) =>
        Effect.gen(function* () {
          const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
          const provider: ServerProvider = {
            instanceId: existing.modelSelection.instanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-11-08T00:00:00.000Z",
            models: [
              {
                slug: "gpt-5",
                name: "GPT",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "effort",
                      label: "Effort",
                      type: "select",
                      options: [{ id: "high", label: "High" }],
                    },
                  ],
                },
              },
            ],
            slashCommands: [],
            skills: [],
          };
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                masterRepository,
                saved,
                [existing],
                {},
                {},
                catalog === "missing"
                  ? []
                  : [{ ...provider, models: catalog === "empty" ? [] : provider.models }],
              ),
            ),
          );
          const modelSelection = {
            instanceId: provider.instanceId,
            model,
            options,
            quotaAwareAuto: true,
          };
          const selection =
            field === "fallback"
              ? { fallbackModelSelections: [modelSelection] }
              : { modelSelection };
          const result =
            operation === "update"
              ? mcp.updateScheduledTask(client, { scheduledTaskId: existing.id, ...selection })
              : mcp.scheduleTask(client, {
                  projectId,
                  prompt: "Run checks",
                  schedule,
                  ...selection,
                });
          assert.equal((yield* result.pipe(Effect.flip)).code, code);
          assert.deepEqual(
            (yield* mcp.listScheduledTasks(client, {})).tasks[0]?.modelSelection,
            existing.modelSelection,
          );
          assert.deepEqual(yield* Ref.get(saved), []);
        }),
    );

    it.effect.each(
      ["create", "update"].flatMap((operation) =>
        ["missing", "not installed"].map((account) => ({ operation, account })),
      ),
    )(
      "saves on $operation a scheduled fallback for an account $account here",
      ({ operation, account }) =>
        Effect.gen(function* () {
          // Another machine's account, with a custom model and an option this one does not list.
          const fallback = {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-custom",
            options: [{ id: "serviceTier", value: "fast" }],
            quotaAwareAuto: true,
          };
          const savedFallbacks: Array<ReadonlyArray<ModelSelection> | undefined> = [];
          const withoutCli: ServerProvider = {
            instanceId: fallback.instanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            installed: false,
            version: null,
            status: "error",
            auth: { status: "unknown" },
            checkedAt: "2026-11-08T00:00:00.000Z",
            models: [
              {
                slug: "claude-opus",
                name: "Claude Opus",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "effort",
                      label: "Effort",
                      type: "select",
                      options: [{ id: "high", label: "High" }],
                    },
                  ],
                },
              },
            ],
            slashCommands: [],
            skills: [],
          };
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                masterRepository,
                yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
                [existing],
                {},
                {
                  upsert: (input) =>
                    Effect.sync(() => {
                      savedFallbacks.push(input.fallbackModelSelections);
                      return { task: existing };
                    }),
                },
                account === "missing" ? [] : [withoutCli],
              ),
            ),
          );
          const fallbackModelSelections = [fallback];
          yield* operation === "update"
            ? mcp.updateScheduledTask(client, {
                scheduledTaskId: existing.id,
                fallbackModelSelections,
              })
            : mcp.scheduleTask(client, {
                projectId,
                prompt: "Run checks",
                schedule,
                fallbackModelSelections,
              });
          assert.deepEqual(savedFallbacks, [fallbackModelSelections]);
        }),
    );

    it.effect("refuses a model override for a task bound to a thread", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const boundId = ThreadId.make("thread:bound-model");
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(masterRepository, saved, [{ ...existing, threadId: boundId }], {
              getThreadShell: () =>
                Effect.succeed(liveThreadShell(boundId, { runtimeMode: "approval-required" })),
            }),
          ),
        );
        const error = yield* mcp
          .updateScheduledTask(client, {
            scheduledTaskId: existing.id,
            modelSelection: existing.modelSelection,
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "invalid_request");
        assert.include(error.message, "bound to a thread");
        assert.deepEqual(yield* Ref.get(saved), []);
      }),
    );

    it.effect("starts from the project's default branch", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service(masterRepository, saved)),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef: "origin/master", startFromOrigin: true },
        ]);
      }),
    );

    it.effect("saves a group, keeps it when an update leaves it out, and clears it on null", () =>
      Effect.gen(function* () {
        const stored = yield* Ref.make(existing);
        const groups = yield* Ref.make<ReadonlyArray<string | null | undefined>>([]);
        const tasks: Partial<ScheduledTaskService.ScheduledTaskService["Service"]> = {
          list: () => Ref.get(stored).pipe(Effect.map((task) => ({ tasks: [task] }))),
          upsert: (input) =>
            Ref.update(groups, (saved) => [...saved, input.group]).pipe(
              Effect.andThen(
                Ref.updateAndGet(stored, (task) =>
                  input.group === undefined ? task : { ...task, group: input.group },
                ),
              ),
              Effect.map((task) => ({ task })),
            ),
        };
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service(masterRepository, saved, [], {}, tasks)),
        );
        const created = yield* mcp.scheduleTask(client, {
          projectId,
          prompt: "Check the build",
          schedule,
          group: "Machine care",
        });
        const id = created.scheduledTaskId;
        const renamed = yield* mcp.updateScheduledTask(client, { scheduledTaskId: id, title: "R" });
        const cleared = yield* mcp.updateScheduledTask(client, {
          scheduledTaskId: id,
          group: null,
        });
        assert.deepEqual(
          [created.group, renamed.group, "group" in cleared],
          ["Machine care", "Machine care", false],
        );
        assert.deepEqual(yield* Ref.get(groups), ["Machine care", undefined, null]);
      }),
    );

    it.effect.each([
      { name: "never run", task: {}, runStatus: undefined, outcome: null },
      {
        name: "still running",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "running" },
        runStatus: undefined,
        outcome: "working",
      },
      {
        name: "failed to start",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "failed" },
        runStatus: undefined,
        outcome: "failed",
      },
      {
        name: "started, thread still going",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: "waiting",
        outcome: "working",
      },
      {
        name: "started, thread completed",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: "completed",
        outcome: "completed",
      },
      {
        name: "started, thread failed",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: "failed",
        outcome: "failed",
      },
      {
        name: "started, thread stopped by a user or agent",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: "interrupted",
        stopRequested: true,
        outcome: "failed",
      },
      {
        name: "started, thread cut off by a restart that will continue it",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: "interrupted",
        continues: true,
        outcome: "working",
      },
      {
        name: "started, thread quiet for longer than its provider's turns go",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: "running",
        quietHours: 6,
        outcome: "failed",
      },
      {
        name: "started, thread still going behind a queued run someone cancelled",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: "running",
        cancelledQueuedRun: true,
        outcome: "working",
      },
      {
        name: "started, thread completed before a queued run someone cancelled",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: "completed",
        cancelledQueuedRun: true,
        outcome: "completed",
      },
      {
        name: "started, thread gone",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: undefined,
        outcome: "completed",
      },
      {
        name: "started, thread's turn over while a task it delegated runs",
        task: { lastRunAt: "2026-10-05T01:00:00.000Z", lastRunStatus: "succeeded" },
        runStatus: "completed",
        delegating: true,
        outcome: "working",
      },
      {
        name: "started for its 01:00 occurrence, thread completed",
        task: {
          lastRunAt: "2026-10-05T01:00:00.000Z",
          lastRunStatus: "succeeded",
          lastRunScheduledFor: "2026-10-05T01:00:00.000Z",
        },
        runStatus: "completed",
        outcome: "completed",
        occurrence: "2026-10-05T01:00:00.000Z",
      },
      {
        // Each machine reads a fixed time's occurrence in its own zone, so it carries no offset.
        name: "started for its fixed time, thread completed",
        task: {
          schedule: { type: "fixed_time", timeOfDay: "09:00" },
          lastRunAt: "2026-10-05T01:00:00.000Z",
          lastRunStatus: "succeeded",
          lastRunScheduledFor: "2026-10-05T01:00:00.000Z",
        },
        runStatus: "completed",
        outcome: "completed",
        occurrence: localTime("2026-10-05T01:00:00.000Z"),
      },
      {
        name: "started now by hand, thread completed",
        task: {
          lastRunAt: "2026-10-05T01:00:00.000Z",
          lastRunStatus: "succeeded",
          lastRunScheduledFor: null,
        },
        runStatus: "completed",
        outcome: "completed",
        occurrence: null,
      },
      {
        name: "completed, then its run condition is checking the next one",
        task: {
          lastRunAt: "2026-10-05T01:00:00.000Z",
          lastRunStatus: "succeeded",
          runCheckStartedAt: "2026-10-06T01:00:00.000Z",
          runCheckScheduledFor: "2026-10-06T01:00:00.000Z",
        },
        runStatus: "completed",
        checkingSince: "2026-10-06T01:00:00.000Z",
        checkingFor: "2026-10-06T01:00:00.000Z",
        outcome: "completed",
      },
      {
        name: "completed, then its run condition found no work and was cleared",
        task: {
          lastRunAt: "2026-10-05T01:00:00.000Z",
          lastRunStatus: "succeeded",
          runCondition: null,
          lastNoWorkSkip: {
            at: "2026-10-06T01:00:00.000Z",
            scheduledFor: "2026-10-06T01:00:00.000Z",
            reason: "No open pull requests",
          },
        },
        runStatus: "completed",
        outcome: "completed",
      },
      {
        name: "never run, its run condition checking",
        task: { runCheckStartedAt: "2026-10-05T01:00:00.000Z" },
        runStatus: undefined,
        checkingSince: "2026-10-05T01:00:00.000Z",
        outcome: null,
      },
      {
        name: "routed to another provider",
        task: {
          threadId: null,
          lastRunAt: "2026-10-05T01:00:00.000Z",
          lastRunStatus: "succeeded",
        },
        runStatus: "completed",
        outcome: "completed",
        routedModel: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" },
      },
      {
        name: "started after an earlier skip",
        task: {
          lastRunAt: "2026-10-05T01:00:00.000Z",
          lastRunStatus: "succeeded",
          lastNoWorkSkip: { at: "2026-10-04T01:00:00.000Z", scheduledFor: null, reason: null },
        },
        runStatus: "failed",
        outcome: "failed",
      },
    ])(
      "reports the last run as $outcome when it was $name",
      ({ task, runStatus, outcome, checkingSince, checkingFor, ...row }) =>
        Effect.gen(function* () {
          const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
          const listed: ScheduledTask = {
            ...existing,
            ...task,
            lastRunThreadId: ThreadId.make("thread:last-run"),
          } as ScheduledTask;
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(masterRepository, saved, [listed], {
                getThreadRecords: (_threadId, records) =>
                  runStatus === undefined
                    ? Effect.fail("thread is gone" as never)
                    : (records as ReadonlyArray<string>).includes("turnItems")
                      ? Effect.succeed({
                          turnItems:
                            "stopRequested" in row ? [{ type: "run_interrupt_request" }] : [],
                        } as never)
                      : DateTime.now.pipe(
                          Effect.map(
                            (now) =>
                              ({
                                thread: {
                                  id: "thread:last-run",
                                  updatedAt: DateTime.subtract(now, {
                                    hours: "quietHours" in row ? row.quietHours : 0,
                                  }),
                                },
                                runs: [
                                  {
                                    ordinal: 1,
                                    status: runStatus,
                                    threadId: "thread:last-run",
                                    startedAt: "2026-10-05T01:00:00.000Z",
                                    ...("routedModel" in row
                                      ? {
                                          modelSelection: row.routedModel,
                                          crossProviderFailoverFrom: "claudeAgent",
                                        }
                                      : {}),
                                  },
                                  ...("cancelledQueuedRun" in row
                                    ? [
                                        {
                                          ordinal: 2,
                                          status: "cancelled",
                                          threadId: "thread:last-run",
                                          startedAt: null,
                                        },
                                      ]
                                    : []),
                                ],
                                subagents:
                                  "delegating" in row
                                    ? [
                                        {
                                          status: "running",
                                          completionDelivery: null,
                                          childThreadId: null,
                                        },
                                      ]
                                    : [],
                                providerThreads: [],
                              }) as never,
                          ),
                        ),
                restartContinuationPending: () =>
                  Effect.succeed("continues" in row && row.continues === true),
              }),
            ),
          );
          const { tasks } = yield* mcp.listScheduledTasks(client, { projectId });
          assert.deepEqual<unknown>(
            tasks[0]?.lastRun,
            outcome === null
              ? null
              : {
                  at: "2026-10-05T01:00:00.000Z",
                  outcome,
                  ...("stopRequested" in row ? { stopped: true } : {}),
                  ...("occurrence" in row ? { occurrence: row.occurrence } : {}),
                  ...("routedModel" in row
                    ? { modelSelection: row.routedModel, crossProviderFailover: "usageLimit" }
                    : {}),
                },
          );
          assert.equal(tasks[0]?.checkingSince, checkingSince);
          assert.equal(tasks[0]?.checkingFor, checkingFor);
          assert.deepEqual(
            tasks[0]?.lastSkipped,
            "lastNoWorkSkip" in task
              ? { ...task.lastNoWorkSkip, occurrence: task.lastNoWorkSkip.scheduledFor }
              : undefined,
          );
        }),
    );

    it.effect(
      "lists a new-thread task's live runs against its limit and each task's recent run counts, and none for others",
      () =>
        Effect.gen(function* () {
          const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
          // The service counts no live runs for a task its limit does not apply to.
          const unlimited = { ...existing, id: ScheduledTaskId.make("task:unlimited") };
          const counts = {
            last7Days: { outcomes: { skipped: 3 }, skipReasons: { no_work: 3 } },
            last30Days: {
              outcomes: { succeeded: 1, skipped: 9 },
              skipReasons: { no_work: 8, usage_limited: 1 },
            },
          };
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                masterRepository,
                saved,
                [{ ...existing, maxLiveRuns: 2 }, unlimited],
                {},
                {
                  liveRuns: (task) => Effect.succeed(task.id === unlimited.id ? null : 1),
                  recentRunCounts: () => Effect.succeed(new Map([[existing.id, counts]])),
                  memoryStarvation: Effect.succeed(null),
                },
              ),
            ),
          );
          const { tasks } = yield* mcp.listScheduledTasks(client, { projectId });
          assert.deepEqual(
            tasks.map((task) => [task.maxLiveRuns, task.liveRuns, task.runCounts]),
            [
              [2, 1, counts],
              [
                undefined,
                undefined,
                {
                  last7Days: { outcomes: {}, skipReasons: {} },
                  last30Days: { outcomes: {}, skipReasons: {} },
                },
              ],
            ],
          );
        }),
    );

    it.effect(
      "sets and clears a run condition for a full-access caller only, and lists what it did",
      () =>
        Effect.gen(function* () {
          const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
          const saves = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
          const here = EnvironmentId.make("environment:here");
          const vps = EnvironmentId.make("environment:vps");
          const runCondition = { command: "node ~/check.mjs", timeoutSeconds: 60 };
          const lastNoWorkSkip = {
            at: "2026-10-05T01:00:00.000Z",
            scheduledFor: "2026-10-05T01:00:00.000Z",
            reason: "No open pull requests",
          };
          const sharing = (runOn: "one" | "every"): NonNullable<ScheduledTask["shared"]> => ({
            revision: { at: "2026-11-10T00:00:00.000Z", environmentId: here },
            project: { type: "repository", canonicalKey: "github.com/acme/app", title: "App" },
            excludedEnvironmentIds: [],
            runOn,
          });
          const listed: ReadonlyArray<ScheduledTask> = [
            { ...existing, runCondition, lastNoWorkSkip, shared: sharing("one") },
            {
              ...existing,
              id: ScheduledTaskId.make("scheduled-task:every"),
              shared: sharing("every"),
            },
            {
              ...existing,
              id: ScheduledTaskId.make("scheduled-task:unordered"),
              shared: {
                ...sharing("one"),
                project: { type: "repository", canonicalKey: "github.com/acme/other", title: "O" },
              },
            },
          ];
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                masterRepository,
                saved,
                listed,
                {},
                {
                  list: () =>
                    Effect.succeed({
                      tasks: listed,
                      projectMachineOrders: [
                        {
                          project: sharing("one").project,
                          order: [vps, here],
                          witnessEnvironmentId: vps,
                          revision: { at: "2026-11-10T00:00:00.000Z", environmentId: here },
                        },
                      ],
                    }),
                  upsert: (input) =>
                    Ref.update(saves, (all) => [...all, input]).pipe(Effect.as({ task: existing })),
                },
              ),
            ),
          );
          const fullAccess: McpInvocationScope = {
            ...client,
            client: { ...client.client!, access: "full-access" },
          };
          const fullAccessPlanning: McpInvocationScope = {
            ...client,
            client: {
              ...client.client!,
              access: "full-access",
              narrowedTo: { runtimeMode: "full-access", interactionMode: "plan" },
            },
          };
          const every = ScheduledTaskId.make("scheduled-task:every");
          yield* mcp.scheduleTask(fullAccess, {
            projectId,
            prompt: "Review PRs",
            schedule,
            runCondition,
          });
          yield* mcp.updateScheduledTask(fullAccess, {
            scheduledTaskId: existing.id,
            title: "Kept",
          });
          yield* mcp.updateScheduledTask(fullAccess, {
            scheduledTaskId: existing.id,
            runCondition: null,
          });
          // A task without a condition stays editable below full access.
          yield* mcp.updateScheduledTask(client, { scheduledTaskId: every, title: "Kept" });
          assert.deepEqual(
            (yield* Ref.get(saves)).map((input) =>
              "runCondition" in input ? input.runCondition : "omitted",
            ),
            [runCondition, "omitted", null, "omitted"],
          );
          // Setting one needs full access in default mode; a task that has one, the same to edit.
          const refusals: ReadonlyArray<Effect.Effect<object, OrchestratorMcpFailure>> = [
            mcp.scheduleTask(client, { projectId, prompt: "Review PRs", schedule, runCondition }),
            mcp.updateScheduledTask(client, { scheduledTaskId: every, runCondition }),
            mcp.scheduleTask(fullAccessPlanning, {
              projectId,
              prompt: "Review PRs",
              schedule,
              runCondition,
            }),
            mcp.updateScheduledTask(fullAccessPlanning, { scheduledTaskId: every, runCondition }),
            mcp.updateScheduledTask(client, { scheduledTaskId: existing.id, title: "Edited" }),
            mcp.deleteScheduledTask(client, { scheduledTaskId: existing.id }),
          ];
          for (const refused of refusals) {
            assert.include(
              ["runtime_mode_escalation_denied", "interaction_mode_escalation_denied"],
              (yield* refused.pipe(Effect.flip)).code,
            );
          }
          assert.lengthOf(yield* Ref.get(saves), 4);

          const { tasks } = yield* mcp.listScheduledTasks(client, { projectId });
          assert.deepEqual(
            tasks.map((task) => [
              task.runCondition,
              task.lastSkipped,
              task.machineOrder,
              task.machineWitness,
              task.definedOn,
              task.definedAt,
            ]),
            [
              [
                runCondition,
                { ...lastNoWorkSkip, occurrence: lastNoWorkSkip.scheduledFor },
                [vps, here],
                vps,
                here,
                "2026-11-10T00:00:00.000Z",
              ],
              [undefined, undefined, undefined, undefined, here, "2026-11-10T00:00:00.000Z"],
              [undefined, undefined, [], undefined, here, "2026-11-10T00:00:00.000Z"],
            ],
          );
        }),
    );

    it.effect("saves a fixed-time task's catch-up choice and reads it back", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const saves = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const weekly: ScheduledTask = {
          ...existing,
          id: ScheduledTaskId.make("scheduled-task:weekly"),
          schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1] },
          catchUpMissedRun: true,
        };
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              saved,
              [weekly, existing],
              {},
              {
                upsert: (input) =>
                  Ref.update(saves, (all) => [...all, input]).pipe(Effect.as({ task: weekly })),
              },
            ),
          ),
        );
        yield* mcp.scheduleTask(client, {
          projectId,
          prompt: "Sync from upstream",
          schedule: weekly.schedule,
          catchUpMissedRun: false,
        });
        yield* mcp.updateScheduledTask(client, { scheduledTaskId: weekly.id, prompt: "Sync" });
        yield* mcp.updateScheduledTask(client, {
          scheduledTaskId: existing.id,
          schedule: weekly.schedule,
          catchUpMissedRun: true,
        });
        assert.deepEqual(
          (yield* Ref.get(saves)).map((input) => input.catchUpMissedRun),
          [false, undefined, true],
        );
        const { tasks } = yield* mcp.listScheduledTasks(client, { projectId });
        assert.deepEqual(
          [weekly.id, existing.id].map(
            (id) => tasks.find((task) => task.scheduledTaskId === id)?.catchUpMissedRun,
          ),
          [true, undefined],
        );
      }),
    );

    it.effect(
      "refuses to bind a shared task to a thread, run one machine of an unshared task, or catch up a schedule without fixed times",
      () =>
        Effect.gen(function* () {
          const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(service(masterRepository, saved)),
          );
          const created = yield* mcp
            .scheduleTask(client, {
              projectId,
              prompt: "Check the build",
              schedule,
              shared: true,
              bindToCurrentThread: true,
            })
            .pipe(Effect.flip);
          const updated = yield* mcp
            .updateScheduledTask(client, {
              scheduledTaskId: existing.id,
              shared: true,
              bindToCurrentThread: true,
            })
            .pipe(Effect.flip);
          assert.deepEqual([created.code, updated.code], ["invalid_request", "invalid_request"]);

          const oneMachineErrors = [
            yield* mcp
              .scheduleTask(client, {
                projectId,
                prompt: "Check the build",
                schedule,
                oneMachine: true,
              })
              .pipe(Effect.flip),
            yield* mcp
              .updateScheduledTask(client, { scheduledTaskId: existing.id, oneMachine: true })
              .pipe(Effect.flip),
          ];
          for (const error of oneMachineErrors) {
            assert.deepEqual(
              { code: error.code, message: error.message },
              {
                code: "invalid_request",
                message: "oneMachine needs a shared task: pass shared: true as well.",
              },
            );
          }

          const catchUpErrors = [
            yield* mcp
              .scheduleTask(client, {
                projectId,
                prompt: "Check the build",
                schedule,
                catchUpMissedRun: true,
              })
              .pipe(Effect.flip),
            yield* mcp
              .updateScheduledTask(client, { scheduledTaskId: existing.id, catchUpMissedRun: true })
              .pipe(Effect.flip),
          ];
          for (const error of catchUpErrors) {
            assert.deepEqual(
              { code: error.code, message: error.message },
              {
                code: "invalid_request",
                message:
                  "catchUpMissedRun applies only to a fixed_time schedule: other schedules never catch up.",
              },
            );
          }
          assert.deepEqual(yield* Ref.get(saved), []);
        }),
    );

    it.effect("schedules a task that reads a prompt file, and keeps the file unless told", () =>
      Effect.gen(function* () {
        const promptFile = {
          path: "automations/daily.md",
          lastRead: { at: "2026-11-10T00:00:00.000Z", ref: "origin/main", commit: "c1" },
        };
        const fileTask: ScheduledTask = { ...existing, prompt: "Run the daily check.", promptFile };
        const saves = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              saved,
              [fileTask],
              {},
              {
                upsert: (input) =>
                  Ref.update(saves, (all) => [...all, input]).pipe(Effect.as({ task: fileTask })),
              },
            ),
          ),
        );

        const created = yield* mcp.scheduleTask(client, {
          projectId,
          promptFile: "automations/daily.md",
          schedule,
        });
        assert.deepEqual(created.promptFile, promptFile);
        yield* mcp.updateScheduledTask(client, {
          scheduledTaskId: existing.id,
          promptFile: null,
          prompt: "Typed instead.",
        });
        assert.deepEqual(
          (yield* Ref.get(saves)).map((input) => [input.title, input.prompt, input.promptFile]),
          [
            ["automations/daily.md", undefined, "automations/daily.md"],
            [existing.title, "Typed instead.", null],
          ],
        );

        const refusals = [
          mcp.scheduleTask(client, {
            projectId,
            prompt: "Run it",
            promptFile: "automations/daily.md",
            schedule,
          }),
          mcp.updateScheduledTask(client, { scheduledTaskId: existing.id, prompt: "Run it" }),
        ];
        const messages = [];
        for (const refused of refusals) messages.push((yield* refused.pipe(Effect.flip)).message);
        assert.deepEqual(messages, [
          "Pass `prompt` or `promptFile`, not both: a task with a prompt file runs what the file says.",
          "This task reads its prompt from automations/daily.md. To give it a prompt instead, pass promptFile: null with prompt.",
        ]);
        assert.deepEqual(
          (yield* mcp.listScheduledTasks(client, { projectId })).tasks[0]?.promptFile,
          promptFile,
        );
      }),
    );

    describe("machines a shared task leaves out", () => {
      const work = EnvironmentId.make("environment:work-machine");
      const vps = EnvironmentId.make("environment:vps");
      const sharing = (
        excludedEnvironmentIds: ReadonlyArray<EnvironmentId>,
        runOn?: "one" | "every",
      ): NonNullable<ScheduledTask["shared"]> => ({
        revision: { at: "2026-11-10T00:00:00.000Z", environmentId: client.environmentId },
        project: { type: "none" },
        excludedEnvironmentIds,
        ...(runOn === undefined ? {} : { runOn }),
      });
      const sharedTask = (shared: ScheduledTask["shared"]): ScheduledTask => ({
        ...existing,
        shared,
      });
      // Stores what the service saves, so a later call reads it back the way the real one does.
      // Reached without a link from here: in the project's machine order, or pulling from here.
      const cpc = EnvironmentId.make("environment:cpc");
      const storeFor = (initial: ReadonlyArray<ScheduledTask>) =>
        Effect.gen(function* () {
          const stored = yield* Ref.make(initial);
          const saves = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
          const tasks: Partial<ScheduledTaskService.ScheduledTaskService["Service"]> = {
            knownMachineIds: () => Effect.succeed([cpc]),
            list: () => Ref.get(stored).pipe(Effect.map((listed) => ({ tasks: listed }))),
            upsert: (input) =>
              Ref.update(saves, (all) => [...all, input]).pipe(
                Effect.andThen(
                  Ref.modify(stored, (listed) => {
                    const before = listed.find((task) => task.id === input.id);
                    const task: ScheduledTask = {
                      ...(before ?? existing),
                      id: input.id ?? existing.id,
                      shared:
                        input.shared === undefined
                          ? before?.shared
                          : input.shared === null
                            ? undefined
                            : sharing(
                                input.shared.excludedEnvironmentIds,
                                input.shared.runOn ?? before?.shared?.runOn,
                              ),
                    };
                    return [
                      task,
                      [...listed.filter((other) => other.id !== task.id), task] as const,
                    ];
                  }),
                ),
                Effect.map((task) => ({ task })),
              ),
          };
          return { saves, tasks };
        });
      const run = <A, E>(
        initial: ReadonlyArray<ScheduledTask>,
        body: (
          mcp: OrchestratorMcpService.OrchestratorMcpService["Service"],
          saves: Ref.Ref<ReadonlyArray<ScheduledTaskUpsertInput>>,
        ) => Effect.Effect<A, E>,
      ) =>
        Effect.gen(function* () {
          const { saves, tasks } = yield* storeFor(initial);
          const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(service(masterRepository, saved, [], {}, tasks, [], [work, vps])),
          );
          return yield* body(mcp, saves);
        });
      const sharedAs = (saves: ReadonlyArray<ScheduledTaskUpsertInput>) =>
        saves.map((input) => input.shared);

      it.effect("creates a shared task that leaves the work machine out, and reads it back", () =>
        run([], (mcp, saves) =>
          Effect.gen(function* () {
            const created = yield* mcp.scheduleTask(client, {
              projectId,
              prompt: "Check the build",
              schedule,
              shared: true,
              oneMachine: true,
              excludedMachines: [work, work],
            });
            assert.deepEqual(sharedAs(yield* Ref.get(saves)), [
              { excludedEnvironmentIds: [work], runOn: "one" },
            ]);
            assert.deepEqual([created.excludedMachines, created.oneMachine], [[work], true]);
            const listed = yield* mcp.listScheduledTasks(client, { projectId });
            assert.deepEqual(listed.tasks[0]?.excludedMachines, [work]);
          }),
        ),
      );

      it.effect("leaves excludedMachines out of the summary of a task that excludes none", () =>
        run([sharedTask(sharing([]))], (mcp) =>
          Effect.gen(function* () {
            const listed = yield* mcp.listScheduledTasks(client, { projectId });
            assert.equal("excludedMachines" in (listed.tasks[0] ?? {}), false);
          }),
        ),
      );

      it.effect("keeps the stored machines and run mode when an update does not mention them", () =>
        run([sharedTask(sharing([work], "one"))], (mcp, saves) =>
          Effect.gen(function* () {
            yield* mcp.updateScheduledTask(client, { scheduledTaskId: existing.id, shared: true });
            yield* mcp.updateScheduledTask(client, {
              scheduledTaskId: existing.id,
              title: "Renamed",
            });
            assert.deepEqual(sharedAs(yield* Ref.get(saves)), [
              { excludedEnvironmentIds: [work], runOn: "one" },
              undefined,
            ]);
            const listed = yield* mcp.listScheduledTasks(client, { projectId });
            assert.deepEqual(
              [listed.tasks[0]?.excludedMachines, listed.tasks[0]?.oneMachine],
              [[work], true],
            );
          }),
        ),
      );

      it.effect("keeps the stored machines when only the run mode changes", () =>
        run([sharedTask(sharing([work], "one"))], (mcp, saves) =>
          Effect.gen(function* () {
            yield* mcp.updateScheduledTask(client, {
              scheduledTaskId: existing.id,
              oneMachine: false,
            });
            assert.deepEqual(sharedAs(yield* Ref.get(saves)), [
              { excludedEnvironmentIds: [work], runOn: "every" },
            ]);
          }),
        ),
      );

      it.effect("replaces the stored machines when an update names others, or none", () =>
        run([sharedTask(sharing([work], "one"))], (mcp, saves) =>
          Effect.gen(function* () {
            yield* mcp.updateScheduledTask(client, {
              scheduledTaskId: existing.id,
              excludedMachines: [vps],
            });
            yield* mcp.updateScheduledTask(client, {
              scheduledTaskId: existing.id,
              excludedMachines: [],
            });
            assert.deepEqual(sharedAs(yield* Ref.get(saves)), [
              { excludedEnvironmentIds: [vps], runOn: "one" },
              { excludedEnvironmentIds: [], runOn: "one" },
            ]);
          }),
        ),
      );

      it.effect("keeps the machines of a task a repeated create saves over", () =>
        run([], (mcp, saves) =>
          Effect.gen(function* () {
            const request = {
              projectId,
              prompt: "Check the build",
              schedule,
              shared: true,
              clientRequestId: "same-request",
            } as const;
            yield* mcp.scheduleTask(client, { ...request, excludedMachines: [work] });
            yield* mcp.scheduleTask(client, request);
            assert.deepEqual(sharedAs(yield* Ref.get(saves)), [
              { excludedEnvironmentIds: [work] },
              { excludedEnvironmentIds: [work] },
            ]);
          }),
        ),
      );

      it.effect.each([
        {
          name: "this machine",
          machines: [client.environmentId],
          message: `excludedMachines includes this machine (${client.environmentId}). A task can't be excluded from the machine it is saved on.`,
        },
        {
          name: "a machine no copy reaches",
          machines: [work, cpc, EnvironmentId.make("environment:stranger")],
          message:
            "excludedMachines names environment:stranger, which no copy of this task reaches: this environment does not link to it, it is not in the project's machine order, and it has not pulled shared tasks from here in the last 30 days. Use environmentId values from t3_environment_links.",
        },
      ])("refuses to exclude $name", ({ machines, message }) =>
        run([sharedTask(sharing([work], "one"))], (mcp, saves) =>
          Effect.gen(function* () {
            const errors = [
              yield* mcp
                .scheduleTask(client, {
                  projectId,
                  prompt: "Check the build",
                  schedule,
                  shared: true,
                  excludedMachines: machines,
                })
                .pipe(Effect.flip),
              yield* mcp
                .updateScheduledTask(client, {
                  scheduledTaskId: existing.id,
                  excludedMachines: machines,
                })
                .pipe(Effect.flip),
            ];
            assert.deepEqual(
              errors.map((error) => ({ code: error.code, message: error.message })),
              errors.map(() => ({ code: "invalid_request", message })),
            );
            assert.deepEqual(yield* Ref.get(saves), []);
          }),
        ),
      );

      it.effect("records only a peer link that pulls for its own environment", () =>
        Effect.gen(function* () {
          const recorded = yield* Ref.make<ReadonlyArray<boolean>>([]);
          const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                masterRepository,
                saved,
                [],
                {},
                {
                  sharedCopies: (_forEnvironmentId, { recordPuller }) =>
                    Ref.update(recorded, (all) => [...all, recordPuller]).pipe(
                      Effect.as({ tasks: [], deletions: [], projectMachineOrders: [] }),
                    ),
                },
              ),
            ),
          );
          const peer = (linkedFrom: EnvironmentId | undefined): McpInvocationScope => ({
            ...client,
            client: {
              ...client.client!,
              linked: true,
              ...(linkedFrom === undefined ? {} : { linkedFrom }),
            },
          });
          for (const scope of [client, peer(undefined), peer(work), peer(cpc)]) {
            yield* mcp.sharedScheduledTasks(scope, { forEnvironmentId: cpc });
          }
          assert.deepEqual(yield* Ref.get(recorded), [false, false, false, true]);
        }),
      );

      it.effect(
        "lets a linked machine claim a shared task run only for itself or from itself",
        () =>
          Effect.gen(function* () {
            const claims = yield* Ref.make<ReadonlyArray<unknown>>([]);
            const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
              Effect.provide(
                service(
                  masterRepository,
                  yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
                  [{ ...existing, lastRunAt: "2026-11-12T07:35:01.000Z", lastRunStatus: "failed" }],
                  {},
                  {
                    claimOccurrence: (input) =>
                      Ref.update(claims, (all) => [...all, input]).pipe(Effect.as(input.holder)),
                  },
                ),
              ),
            );
            const peer = (linkedFrom: EnvironmentId): McpInvocationScope => ({
              ...client,
              client: { ...client.client!, linked: true, linkedFrom },
            });
            const claim = (
              scope: McpInvocationScope,
              holder: EnvironmentId,
              replaces: EnvironmentId | null,
            ) =>
              mcp.claimScheduledTaskOccurrence(scope, {
                scheduledTaskId: existing.id,
                occurrence: "2026-11-12T07:35:00.000Z",
                holder,
                replaces,
              });
            const refused = yield* Effect.all([
              claim(client, work, null).pipe(Effect.flip),
              claim(peer(cpc), work, null).pipe(Effect.flip),
              claim(peer(cpc), work, client.environmentId).pipe(Effect.flip),
            ]);
            assert.deepEqual(
              refused.map((error) => error.code),
              ["capability_denied", "capability_denied", "capability_denied"],
            );
            assert.deepEqual(yield* claim(peer(cpc), cpc, null), { holder: cpc });
            assert.deepEqual(yield* claim(peer(cpc), work, cpc), { holder: work });
            // Taking over from another machine tells the service whether this one's last run failed.
            assert.deepEqual(yield* claim(peer(cpc), cpc, work), { holder: cpc });
            const asked = (holder: EnvironmentId, replaces: EnvironmentId | null) => ({
              taskId: existing.id,
              occurrence: "2026-11-12T07:35:00.000Z",
              holder,
              replaces,
              by: cpc,
            });
            assert.deepEqual(yield* Ref.get(claims), [
              { ...asked(cpc, null), lastRunFailed: false },
              { ...asked(work, cpc), lastRunFailed: false },
              { ...asked(cpc, work), lastRunFailed: true },
            ]);
          }),
      );

      it.effect("excludes a machine this one does not link to but whose copies it serves", () =>
        run([sharedTask(sharing([]))], (mcp, saves) =>
          Effect.gen(function* () {
            yield* mcp.scheduleTask(client, {
              projectId,
              prompt: "Check the build",
              schedule,
              shared: true,
              excludedMachines: [cpc],
            });
            yield* mcp.updateScheduledTask(client, {
              scheduledTaskId: existing.id,
              excludedMachines: [cpc, work],
            });
            assert.deepEqual(sharedAs(yield* Ref.get(saves)), [
              { excludedEnvironmentIds: [cpc] },
              { excludedEnvironmentIds: [cpc, work] },
            ]);
          }),
        ),
      );

      it.effect("sets the project's machine order through a one-machine task", () => {
        const everyMachine = ScheduledTaskId.make("scheduled-task:every-machine");
        return run(
          [sharedTask(sharing([], "one")), { ...existing, id: everyMachine, shared: sharing([]) }],
          (mcp, saves) =>
            Effect.gen(function* () {
              yield* mcp.updateScheduledTask(client, {
                scheduledTaskId: existing.id,
                machineOrder: [vps, client.environmentId, vps],
              });
              yield* mcp.scheduleTask(client, {
                projectId,
                prompt: "Check the build",
                schedule,
                shared: true,
                oneMachine: true,
                machineOrder: [cpc, client.environmentId],
                machineWitness: cpc,
              });
              yield* mcp.updateScheduledTask(client, {
                scheduledTaskId: existing.id,
                machineWitness: null,
              });
              assert.deepEqual(sharedAs(yield* Ref.get(saves)), [
                {
                  excludedEnvironmentIds: [],
                  runOn: "one",
                  machineOrder: [vps, client.environmentId],
                },
                {
                  excludedEnvironmentIds: [],
                  runOn: "one",
                  machineOrder: [cpc, client.environmentId],
                  witnessEnvironmentId: cpc,
                },
                { excludedEnvironmentIds: [], runOn: "one", witnessEnvironmentId: null },
              ]);

              const refusals = [
                mcp.scheduleTask(client, {
                  projectId,
                  prompt: "Check the build",
                  schedule,
                  shared: true,
                  machineOrder: [vps],
                }),
                mcp.updateScheduledTask(client, {
                  scheduledTaskId: everyMachine,
                  machineOrder: [vps],
                }),
                mcp.updateScheduledTask(client, {
                  scheduledTaskId: everyMachine,
                  machineWitness: vps,
                }),
                mcp.updateScheduledTask(client, {
                  scheduledTaskId: existing.id,
                  machineOrder: [EnvironmentId.make("environment:stranger")],
                }),
              ];
              const messages = [];
              for (const refused of refusals)
                messages.push((yield* refused.pipe(Effect.flip)).message);
              assert.deepEqual(messages, [
                "machineOrder and machineWitness set up the machines of one-machine tasks: pass shared: true and oneMachine: true as well.",
                "machineOrder and machineWitness set up the machines of one-machine tasks: pass shared: true and oneMachine: true as well.",
                "machineOrder and machineWitness set up the machines of one-machine tasks: pass shared: true and oneMachine: true as well.",
                `machineOrder names environment:stranger, which is not this machine (${client.environmentId}), not linked from it, not in the project's machine order and has not pulled shared tasks from here in the last 30 days. Use environmentId values from t3_environment_links.`,
              ]);
              assert.lengthOf(yield* Ref.get(saves), 3);
            }),
        );
      });

      it.effect.each([
        { reason: "witness_not_in_order", update: true },
        { reason: "witness_unconfirmed", update: false },
      ] as const)(
        "answers a witness the service refuses ($reason) as an invalid request",
        ({ reason, update }) =>
          Effect.gen(function* () {
            const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
            const message = "Refused for its witness.";
            const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
              Effect.provide(
                service(
                  masterRepository,
                  saved,
                  [],
                  {},
                  {
                    knownMachineIds: () => Effect.succeed([]),
                    list: () => Effect.succeed({ tasks: [sharedTask(sharing([], "one"))] }),
                    upsert: () => Effect.fail(new ScheduledTaskError({ message, reason })),
                  },
                  [],
                  [work, vps],
                ),
              ),
            );
            const refused = yield* (
              update
                ? mcp.updateScheduledTask(client, {
                    scheduledTaskId: existing.id,
                    machineWitness: vps,
                  })
                : mcp.scheduleTask(client, {
                    projectId,
                    prompt: "Check the build",
                    schedule,
                    shared: true,
                    oneMachine: true,
                    machineWitness: vps,
                  })
            ).pipe(Effect.flip);
            assert.deepEqual([refused.code, refused.message], ["invalid_request", message]);
          }),
      );

      it.effect("refuses excludedMachines on a task that is not shared", () =>
        run([existing], (mcp, saves) =>
          Effect.gen(function* () {
            const errors = [
              yield* mcp
                .scheduleTask(client, {
                  projectId,
                  prompt: "Check the build",
                  schedule,
                  excludedMachines: [work],
                })
                .pipe(Effect.flip),
              yield* mcp
                .updateScheduledTask(client, {
                  scheduledTaskId: existing.id,
                  excludedMachines: [work],
                })
                .pipe(Effect.flip),
              yield* mcp
                .updateScheduledTask(client, {
                  scheduledTaskId: existing.id,
                  shared: false,
                  excludedMachines: [work],
                })
                .pipe(Effect.flip),
            ];
            for (const error of errors) {
              assert.deepEqual(
                { code: error.code, message: error.message },
                {
                  code: "invalid_request",
                  message: "excludedMachines needs a shared task: pass shared: true as well.",
                },
              );
            }
            assert.deepEqual(yield* Ref.get(saves), []);
          }),
        ),
      );
    });
    it.effect("uses the environment's default model when the project inherits it", () =>
      Effect.gen(function* () {
        const environmentDefault = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
        };
        const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              [existing],
              {},
              {},
              [],
              [],
              inputs,
              { project: null, environment: environmentDefault },
            ),
          ),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(
          (yield* Ref.get(inputs)).map((input) => input.modelSelection),
          [environmentDefault],
        );
      }),
    );

    it.effect.each([
      {
        name: "drops an emoji the limit splits",
        prompt: `${"a".repeat(79)}😀 rest`,
        title: "a".repeat(79),
      },
      {
        name: "keeps an emoji that ends at the limit",
        prompt: `${"a".repeat(78)}😀 rest`,
        title: `${"a".repeat(78)}😀`,
      },
    ])("a prompt-derived title $name", ({ prompt, title }) =>
      Effect.gen(function* () {
        const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              [existing],
              {},
              {},
              [],
              [],
              inputs,
            ),
          ),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt, schedule });
        assert.deepEqual(
          (yield* Ref.get(inputs)).map((input) => input.title),
          [title],
        );
      }),
    );

    it.effect("keeps one thread when fresh sessions are turned off before the first run", () =>
      Effect.gen(function* () {
        const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              [{ ...existing, threadMode: "fresh_session" }],
              {},
              {},
              [],
              [],
              inputs,
            ),
          ),
        );
        yield* mcp.updateScheduledTask(client, {
          scheduledTaskId: existing.id,
          freshSession: false,
        });
        yield* mcp.updateScheduledTask(client, {
          scheduledTaskId: existing.id,
          bindToCurrentThread: false,
        });
        assert.deepEqual(
          (yield* Ref.get(inputs)).map((input) => input.threadMode),
          ["continue", "new_thread"],
        );
      }),
    );

    it.effect(
      "refuses unbinding into fresh sessions in one call, which would keep the thread",
      () =>
        Effect.gen(function* () {
          const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                masterRepository,
                yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
                [
                  {
                    ...existing,
                    threadId: ThreadId.make("thread:scheduled-base"),
                    threadMode: "continue",
                  },
                ],
                {},
                {},
                [],
                [],
                inputs,
              ),
            ),
          );
          const refused = yield* mcp
            .updateScheduledTask(client, {
              scheduledTaskId: existing.id,
              bindToCurrentThread: false,
              freshSession: true,
            })
            .pipe(Effect.flip);
          assert.include(refused.message, "first unbind it");
          assert.deepEqual(yield* Ref.get(inputs), []);
        }),
    );

    it.effect("follows the default branch when a task is unbound from its thread", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(masterRepository, saved, [
              {
                ...existing,
                threadId: ThreadId.make("thread:scheduled-base"),
                threadMode: "continue",
              },
            ]),
          ),
        );
        yield* mcp.updateScheduledTask(client, {
          scheduledTaskId: existing.id,
          bindToCurrentThread: false,
        });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef: "origin/master", startFromOrigin: true },
        ]);
      }),
    );

    it.effect("keeps the saved workspace when an unbound task stays unbound", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service(masterRepository, saved)),
        );
        yield* mcp.updateScheduledTask(client, {
          scheduledTaskId: existing.id,
          bindToCurrentThread: false,
        });
        assert.deepEqual(yield* Ref.get(saved), [{ type: "root" }]);
      }),
    );

    it.effect.each([
      {
        name: "no remote, only master",
        remote: null,
        remoteDefault: null,
        refs: ["refs/heads/master"],
        baseRef: "master",
      },
      {
        name: "no remote, main and master",
        remote: null,
        remoteDefault: null,
        refs: ["refs/heads/master", "refs/heads/main"],
        baseRef: "main",
      },
      {
        name: "no remote, neither main nor master",
        remote: null,
        remoteDefault: null,
        refs: ["refs/heads/develop"],
        baseRef: "develop",
      },
      {
        name: "no remote, neither main nor master, a detached checkout",
        remote: null,
        remoteDefault: null,
        refs: ["refs/heads/trunk", "HEAD"],
        detached: true,
        baseRef: "abc123",
      },
      {
        name: "a single-branch clone of a feature branch, no recorded HEAD",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/heads/topic", "refs/remotes/origin/topic"],
        baseRef: "refs/remotes/origin/HEAD",
      },
      {
        name: "a single-branch clone of a feature branch, a recorded HEAD",
        remote: "origin",
        remoteDefault: "trunk",
        refs: ["refs/heads/topic", "refs/remotes/origin/topic"],
        baseRef: "refs/remotes/origin/HEAD",
      },
      {
        name: "no recorded HEAD, remote main and a stale local master",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/heads/master", "refs/remotes/origin/main"],
        baseRef: "refs/remotes/origin/HEAD",
      },
      {
        name: "no recorded HEAD, master only on the remote",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/remotes/origin/master"],
        baseRef: "refs/remotes/origin/HEAD",
      },
      {
        name: "no recorded HEAD, local main and master only on the remote",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/heads/main", "refs/remotes/origin/master"],
        baseRef: "refs/remotes/origin/HEAD",
      },
      {
        name: "no recorded HEAD, nothing conventional on the remote, local main",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/heads/main", "refs/remotes/origin/develop"],
        baseRef: "refs/remotes/origin/HEAD",
      },
      {
        name: "a recorded HEAD whose branch is gone",
        remote: "origin",
        remoteDefault: "main",
        refs: ["refs/heads/main", "refs/remotes/origin/master"],
        baseRef: "refs/remotes/origin/HEAD",
      },
      {
        name: "a remote not called origin",
        remote: "upstream",
        remoteDefault: "develop",
        refs: ["refs/remotes/upstream/develop"],
        baseRef: "upstream/develop",
      },
      {
        name: "a remote not called origin, no recorded HEAD",
        remote: "upstream",
        remoteDefault: null,
        refs: ["refs/remotes/upstream/main"],
        baseRef: "refs/remotes/upstream/HEAD",
      },
    ])("$name starts from $baseRef", ({ remote, remoteDefault, refs, detached, baseRef }) =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const gitFailure = (cwd: string, detail: string) =>
          new GitCommandError({ operation: "GitVcsDriver.test", command: "git", cwd, detail });
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              {
                resolvePrimaryRemoteName: (cwd) =>
                  remote === null
                    ? Effect.fail(gitFailure(cwd, "No git remote is configured."))
                    : Effect.succeed(remote),
                resolveDefaultBranchName: () => Effect.succeed(remoteDefault),
                resolveCommit: ({ cwd, revision }) =>
                  refs.includes(revision)
                    ? Effect.succeed({ commitSha: "abc123" })
                    : Effect.fail(gitFailure(cwd, "Needed a single revision")),
                // A repository here has its first local branch checked out unless detached.
                resolveBranchName: () =>
                  Effect.succeed(
                    detached === true
                      ? null
                      : (refs
                          .find((ref) => ref.startsWith("refs/heads/"))
                          ?.slice("refs/heads/".length) ?? null),
                  ),
              },
              saved,
            ),
          ),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef, startFromOrigin: true },
        ]);
      }),
    );
  });
  it.effect(
    "reports the child run's selection after a restart and the thread selection before launch",
    () =>
      Effect.gen(function* () {
        const runSelection = {
          instanceId: ProviderInstanceId.make("claudeAgent-personal"),
          model: "claude-opus-4-6",
          options: [
            { id: "effort", value: "max" },
            { id: "fastMode", value: true },
          ],
        } as const;
        const threadSelection = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        } as const;
        let hasRun = true;
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent-work"),
          model: "claude-sonnet-4-6",
          status: "running",
          result: null,
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection([task])
                  : ({
                      ...childProjection,
                      thread: { ...childProjection.thread, modelSelection: threadSelection },
                      runs: hasRun
                        ? [
                            {
                              id: RunId.make("run:mcp-restarted-child"),
                              ordinal: 1,
                              status: "running",
                              modelSelection: runSelection,
                              activeAttemptId: "attempt:mcp-restarted-child",
                            },
                          ]
                        : [],
                      // Claude ran the requested Opus on Sonnet.
                      providerTurns: [
                        {
                          runAttemptId: "attempt:mcp-restarted-child",
                          ordinal: 1,
                          model: "claude-sonnet-4-6",
                        },
                      ],
                    } as unknown as OrchestrationV2ThreadProjection),
              ),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([]),
          adapterRegistryLayer([]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          for (const [selection, executedModel] of [
            [runSelection, "claude-sonnet-4-6"],
            [threadSelection, null],
          ] as const) {
            const result = yield* service.taskStatus(scope, taskId);
            assert.equal(result.providerInstanceId, selection.instanceId);
            assert.equal(result.model, selection.model);
            assert.deepEqual(result.options, selection.options);
            assert.equal(result.executedModel, executedModel);
            hasRun = false;
          }
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect(
    "inherits delegated options, merges overrides, and resets on explicit clearing or a new target",
    () =>
      Effect.gen(function* () {
        const peerId = ProviderInstanceId.make("codex-subscription-2");
        const antigravityId = ProviderInstanceId.make("antigravity");
        const driver = ProviderDriverKind.make("codex");
        const inherited = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "serviceTier", value: "priority" },
          ],
        } as const;
        const override = [{ id: "reasoningEffort", value: "max" }] as const;
        const parentWithoutCatalog = { ...inherited, model: "other-model" };
        const cases = [
          {
            name: "partial override",
            target: { options: override },
            expected: { ...inherited, options: [...override, inherited.options[1]] },
          },
          {
            name: "clear with array",
            target: { options: [] },
            expected: { ...inherited, options: [] },
          },
          {
            name: "clear with object while the catalog is absent",
            parent: parentWithoutCatalog,
            target: { options: {} },
            expected: { ...parentWithoutCatalog, options: [] },
          },
          {
            name: "inherit while the catalog is absent",
            parent: parentWithoutCatalog,
            target: {},
            expected: parentWithoutCatalog,
          },
          {
            name: "same model by alias",
            target: { model: "GPT" },
            expected: { ...inherited, model: "GPT" },
          },
          {
            name: "parent named the same model by alias",
            parent: { ...inherited, model: "gpt" },
            target: { model: inherited.model },
            expected: inherited,
          },
          {
            name: "same model as a parent on its alias",
            parent: { ...inherited, model: "gpt" },
            target: { model: inherited.model, options: override },
            expected: { ...inherited, options: [...override, inherited.options[1]] },
          },
          {
            // Auto picks its own model when a child starts, so a model the target names runs as named.
            name: "an Auto parent's model",
            parent: { ...inherited, quotaAwareAuto: true },
            target: { model: inherited.model },
            expected: inherited,
          },
          {
            // Auto would run the options saved for Auto in place of the given ones.
            name: "an Auto parent's model with options",
            parent: { ...inherited, quotaAwareAuto: true },
            target: { model: inherited.model, options: override },
            expected: { ...inherited, options: [...override, inherited.options[1]] },
          },
          {
            name: "change model",
            target: { model: "other-model" },
            expected: { instanceId: codexInstanceId, model: "other-model" },
          },
          {
            name: "change provider with override",
            target: { providerInstanceId: peerId, options: { reasoningEffort: "max" } },
            expected: { instanceId: peerId, model: inherited.model, options: override },
          },
          {
            name: "Antigravity model with a thinking suffix",
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon-high" },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
          },
          {
            name: "explicit Antigravity thinking overrides the suffix",
            target: {
              providerInstanceId: antigravityId,
              model: "gemini-4-neon-high",
              options: { thought_level: "medium" },
            },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "medium" }],
            },
          },
          {
            name: "clear Antigravity suffix options",
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon-high", options: {} },
            expected: { instanceId: antigravityId, model: "gemini-4-neon", options: [] },
          },
          {
            name: "old Ultracode effort level",
            target: { model: "ultracode-model", options: { effort: "ultracode" } },
            expected: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [
                { id: "effort", value: "xhigh" },
                { id: "ultracode", value: true },
              ],
            },
          },
          {
            name: "effort override on an old Ultracode parent",
            parent: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [{ id: "effort", value: "ultracode" }],
            },
            // Listed as the model runs the old level, which it no longer offers by that name.
            inheritedOptions: [
              { id: "effort", value: "xhigh" },
              { id: "ultracode", value: true },
            ],
            target: { options: { effort: "high" } },
            expected: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [
                { id: "effort", value: "high" },
                { id: "ultracode", value: true },
              ],
            },
          },
          {
            name: "a parent's level the model no longer offers, and one saved twice",
            parent: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [
                { id: "effort", value: "max" },
                { id: "effort", value: "high" },
                { id: "effort", value: "xhigh" },
                { id: "ultracode", value: true },
              ],
            },
            inheritedOptions: [
              { id: "effort", value: "high" },
              { id: "ultracode", value: true },
            ],
            target: { model: "ultracode-model" },
            expected: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [
                { id: "effort", value: "high" },
                { id: "ultracode", value: true },
              ],
            },
          },
        ] as const;
        for (const testCase of cases) {
          const parent = "parent" in testCase ? testCase.parent : inherited;
          const commands: Array<unknown> = [];
          const task = {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            providerInstanceId: testCase.expected.instanceId,
            model: testCase.expected.model,
            status: "running",
            result: null,
          };
          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadEventSequence: () => Effect.succeed(0),
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parentProjection(
                        commands.length > 0 ? [task] : [],
                        "parent" in testCase ? testCase.parent : inherited,
                      )
                    : childProjection,
                ),
              dispatch: (command) =>
                Effect.sync(() => {
                  commands.push(command);
                  return {
                    sequence: 1,
                    storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                  } as never;
                }),
            }),
            ServerSettings.layerTest(),
            providerRegistryLayer([
              {
                ...providerSnapshot({
                  instanceId: codexInstanceId,
                  driver,
                  model: inherited.model,
                }),
                models: [
                  ...[inherited.model, "other-model"].map((model) => ({
                    slug: model,
                    name: model,
                    isCustom: false,
                    capabilities: model === inherited.model ? delegationCodexCapabilities : null,
                    ...(model === inherited.model ? { aliases: ["gpt"] } : {}),
                  })),
                  {
                    slug: "ultracode-model",
                    name: "ultracode-model",
                    isCustom: false,
                    capabilities: {
                      optionDescriptors: [
                        {
                          id: "effort",
                          label: "Reasoning",
                          type: "select",
                          options: [
                            { id: "high", label: "High" },
                            { id: "xhigh", label: "Extra High" },
                          ],
                        },
                        { id: "ultracode", label: "Ultracode", type: "boolean" },
                      ],
                    },
                  },
                ],
              },
              providerSnapshot({
                instanceId: peerId,
                driver,
                model: inherited.model,
                modelCapabilities: delegationCodexCapabilities,
              }),
              {
                ...providerSnapshot({
                  instanceId: antigravityId,
                  driver: ProviderDriverKind.make("antigravity"),
                }),
                models: [
                  {
                    slug: "gemini-4-neon",
                    name: "Gemini 4 Neon",
                    isCustom: false,
                    capabilities: {
                      optionDescriptors: [
                        {
                          id: "thought_level",
                          role: "reasoning",
                          label: "Thinking",
                          type: "select",
                          options: [
                            { id: "medium", label: "Medium" },
                            { id: "high", label: "High" },
                          ],
                        },
                      ],
                    },
                  },
                ],
              },
            ]),
            adapterRegistryLayer([codexInstanceId, peerId, antigravityId]),
            Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(CommandRunner.CommandRunner)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const capabilities = yield* service.capabilities(scope);
            assert.deepEqual(
              capabilities.inheritedOptions,
              "inheritedOptions" in testCase ? testCase.inheritedOptions : parent.options,
            );
            yield* service.delegateTask(scope, {
              task: "Review the change.",
              target: yield* decodeTarget(testCase.target),
              mode: "async",
              clientRequestId: testCase.name,
            });
            assert.deepEqual(
              (commands[0] as { modelSelection: unknown }).modelSelection,
              testCase.expected,
              testCase.name,
            );
          }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
        }
      }),
  );

  it.effect(
    "rejects explicit target: null without creating a child while omitted target inherits the parent model",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const inherited = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        } as const;
        const commands: Array<unknown> = [];
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: inherited.instanceId,
          model: inherited.model,
          status: "running",
          result: null,
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [], inherited)
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver,
              model: inherited.model,
              modelCapabilities: delegationCodexCapabilities,
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const nullTargetError = yield* Effect.flip(
            service.delegateTask(scope, {
              task: "Inspect",
              target: null as unknown as undefined,
              mode: "async",
              clientRequestId: "null-target-rejected",
            }),
          );
          assert.equal(nullTargetError.code, "invalid_request");
          assert.include(nullTargetError.message, "must be an object or omitted, not null");
          assert.deepEqual(commands, []);

          const nullCreateThreadsError = yield* Effect.flip(
            service.createThreads(scope, {
              threads: [{ prompt: "Inspect", target: null as unknown as undefined }],
            }),
          );
          assert.equal(nullCreateThreadsError.code, "invalid_request");
          assert.include(nullCreateThreadsError.message, "must be an object or omitted, not null");
          assert.deepEqual(commands, []);

          const nullScheduleError = yield* Effect.flip(
            service.scheduleTask(scope, {
              prompt: "Check",
              schedule: { type: "interval", everyMs: 60_000 },
              modelSelection: null as unknown as undefined,
            }),
          );
          assert.equal(nullScheduleError.code, "invalid_request");
          assert.include(nullScheduleError.message, "must be an object or omitted, not null");

          const nullUpdateScheduleError = yield* Effect.flip(
            service.updateScheduledTask(scope, {
              scheduledTaskId: ScheduledTaskId.make("scheduled:null-model"),
              modelSelection: null as unknown as undefined,
            }),
          );
          assert.equal(nullUpdateScheduleError.code, "invalid_request");
          assert.include(nullUpdateScheduleError.message, "must be an object or omitted, not null");
          assert.deepEqual(commands, []);

          yield* service.delegateTask(scope, {
            task: "Inspect",
            mode: "async",
            clientRequestId: "omitted-target-inherits",
          });
          assert.equal(commands.length, 1);
          assert.deepEqual((commands[0] as { modelSelection: unknown }).modelSelection, inherited);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect("a task may pick the agent's own mode only from a full-access parent", () =>
    Effect.gen(function* () {
      const agentId = ProviderInstanceId.make("acp-agent");
      const mode = [{ id: "_t3/session-mode", value: "yolo" }] as const;
      const delegateFrom = (
        runtimeMode: "approval-required" | "full-access",
        held: ReadonlyArray<{ readonly id: string; readonly value: unknown }> | undefined,
      ) => {
        const commands: Array<unknown> = [];
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: agentId,
          model: "default",
          status: "running",
          result: null,
        };
        const parent = () =>
          parentProjection(commands.length > 0 ? [task] : [], {
            instanceId: agentId,
            model: "default",
            ...(held === undefined ? {} : { options: held }),
          });
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? { ...parent(), thread: { ...parent().thread, runtimeMode } }
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            {
              ...providerSnapshot({
                instanceId: agentId,
                driver: ProviderDriverKind.make("acpRegistry"),
                model: "default",
              }),
              models: [
                {
                  slug: "default",
                  name: "Default",
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "_t3/session-mode",
                        label: "Mode",
                        type: "select",
                        role: "mode",
                        options: [
                          { id: "ask", label: "Ask" },
                          { id: "yolo", label: "YOLO" },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          ]),
          adapterRegistryLayer([agentId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        return Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const outcome = yield* service
            .delegateTask(scope, {
              task: "Review the change.",
              target: yield* decodeTarget({ options: mode }),
              mode: "async",
              clientRequestId: `mode-${runtimeMode}-${held === undefined ? "new" : "held"}`,
            })
            .pipe(Effect.exit);
          return { outcome, commands };
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      };

      const refused = yield* delegateFrom("approval-required", undefined);
      assert.isTrue(Exit.isFailure(refused.outcome));
      assert.include(JSON.stringify(refused.outcome), "runtime_mode_escalation_denied");
      assert.lengthOf(refused.commands, 0);

      // A parent already running in that mode hands it on; a full-access parent may pick it.
      for (const allowed of [
        yield* delegateFrom("approval-required", mode),
        yield* delegateFrom("full-access", undefined),
      ]) {
        assert.isTrue(Exit.isSuccess(allowed.outcome), JSON.stringify(allowed.outcome));
        assert.deepEqual(
          (allowed.commands[0] as { modelSelection: { options: unknown } }).modelSelection.options,
          mode,
        );
      }
    }),
  );
  it.effect.each([
    { name: "a catalog that omits effort", catalog: true },
    { name: "an absent option catalog", catalog: false },
  ])("rejects a named effort before dispatch with $name", ({ catalog }) =>
    Effect.gen(function* () {
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection([]) : childProjection),
          dispatch: () => Effect.die("an invalid target must not dispatch"),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          {
            ...providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
            }),
            models: [
              {
                slug: "gpt-5.4",
                name: "gpt-5.4",
                aliases: ["gpt"],
                isCustom: false,
                capabilities: catalog
                  ? { optionDescriptors: [{ id: "fastMode", label: "Fast", type: "boolean" }] }
                  : null,
              },
            ],
          },
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        for (const model of ["gpt-5.4", "GPT"]) {
          const error = yield* service
            .delegateTask(scope, {
              task: "Review the change.",
              target: yield* decodeTarget({ model, options: { reasoningEffort: "high" } }),
              mode: "async",
              clientRequestId: model,
            })
            .pipe(Effect.flip);
          assert.equal(error.code, "invalid_request", model);
          assert.include(error.message, "Unknown option reasoningEffort", model);
        }
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  // t3_thread_launch keeps a model selection as given, so a thread can hold a model alias, and an
  // option or a value its model lacks.
  it.effect.each(["gpt-5.4", "sol"] as const)(
    "accepts the inherited options it reports back as a delegate target, on a parent model stored as %s",
    (storedModel) =>
      Effect.gen(function* () {
        const inherited = {
          instanceId: codexInstanceId,
          model: storedModel,
          options: [
            { id: "reasoningEffort", value: "low" },
            { id: "fastMode", value: false },
            { id: "serviceTier", value: "priority" },
          ],
        } as const;
        const commands: Array<{ readonly modelSelection?: unknown }> = [];
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: codexInstanceId,
          model: inherited.model,
          status: "running",
          result: null,
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [], inherited)
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command as { readonly modelSelection?: unknown });
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            {
              ...providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
              }),
              models: [
                {
                  slug: "gpt-5.4",
                  name: "GPT-5.4",
                  aliases: ["sol"],
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "reasoningEffort",
                        label: "Reasoning",
                        type: "select",
                        options: [
                          { id: "low", label: "Low" },
                          { id: "high", label: "High" },
                        ],
                      },
                      {
                        id: "serviceTier",
                        label: "Service tier",
                        type: "select",
                        options: [{ id: "flex", label: "Flex" }],
                      },
                    ],
                  },
                },
              ],
            },
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const { inheritedOptions } = yield* service.capabilities(scope);
          yield* service.delegateTask(scope, {
            task: "Review the change.",
            target: yield* decodeTarget({ options: inheritedOptions }),
            mode: "async",
            clientRequestId: "reported",
          });
          // Options the agent names join the inherited ones the model still offers.
          yield* service.delegateTask(scope, {
            task: "Review the change.",
            target: yield* decodeTarget({ options: { reasoningEffort: "high" } }),
            mode: "async",
            clientRequestId: "named",
          });
          // A target that names only the parent's account still inherits its model and options.
          yield* service.delegateTask(scope, {
            task: "Review the change.",
            target: yield* decodeTarget({ providerInstanceId: codexInstanceId }),
            mode: "async",
            clientRequestId: "account",
          });
          assert.deepEqual(inheritedOptions, [inherited.options[0]]);
          assert.deepEqual(
            commands.map((command) => command.modelSelection),
            [
              { ...inherited, options: [inherited.options[0]] },
              { ...inherited, options: [{ id: "reasoningEffort", value: "high" }] },
              { ...inherited, options: [inherited.options[0]] },
            ],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect("starts a task on its role's model, keeping the Auto settings chose", () =>
    Effect.gen(function* () {
      const claudeInstanceId = ProviderInstanceId.make("claude_work");
      const staleInstanceId = ProviderInstanceId.make("claude_stale");
      const maxEffort = { id: "effort", value: "max" };
      const commands: Array<{ readonly modelSelection?: unknown; readonly review?: unknown }> = [];
      const task = {
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        providerInstanceId: codexInstanceId,
        model: "gpt-5.4",
        status: "running",
        result: null,
      };
      let staleRechecked = false;
      const providers = (): ReadonlyArray<ServerProvider> => [
        providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          model: "gpt-5.4",
          modelCapabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                options: [{ id: "max", label: "Max" }],
              },
            ],
          },
        }),
        {
          ...providerSnapshot({
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-opus",
          }),
          models: [
            {
              slug: "claude-opus",
              name: "claude-opus",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "effort",
                    label: "Effort",
                    type: "select",
                    options: [{ id: "max", label: "Max" }],
                  },
                ],
              },
            },
          ],
        },
        staleRechecked
          ? providerSnapshot({
              instanceId: staleInstanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-opus",
            })
          : {
              ...providerSnapshot({
                instanceId: staleInstanceId,
                driver: ProviderDriverKind.make("claudeAgent"),
                model: "claude-retired",
              }),
              installed: false,
              status: "error",
            },
      ];
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(commands.length > 0 ? [task] : [])
                : childProjection,
            ),
          dispatch: (command) =>
            command.type === "delegated_task.request" &&
            command.review !== undefined &&
            command.task.endsWith("Round 4.")
              ? Effect.fail(
                  new Orchestrator.OrchestratorReviewRoundLimitError({
                    commandId: command.commandId,
                    threadId: parentThreadId,
                    part: 1,
                    rounds: 3,
                  }),
                )
              : Effect.sync(() => {
                  commands.push(command as { readonly modelSelection?: unknown });
                  return {
                    sequence: 1,
                    storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                  } as never;
                }),
        }),
        ServerSettings.layerTest({
          delegatedTaskModelSelections: {
            implementation: {
              instanceId: claudeInstanceId,
              model: "claude-opus",
              quotaAwareAuto: true,
            },
            // An account that is gone falls back to the parent's model, as does a model it dropped.
            review: { instanceId: ProviderInstanceId.make("claude_removed"), model: "claude-opus" },
            research: { instanceId: claudeInstanceId, model: "claude-retired" },
            // Its account read unusable with the model, and once rechecked offers it no more.
            design: { instanceId: staleInstanceId, model: "claude-retired" },
          },
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.sync(() => providers()),
          refreshInstance: (instanceId) =>
            Effect.sync(() => {
              if (instanceId === staleInstanceId) staleRechecked = true;
              return providers();
            }),
        }),
        adapterRegistryLayer([codexInstanceId, claudeInstanceId, staleInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const newPartReason = "Split the migration into its own change.";
        for (const [index, [role, target, newReviewPart]] of (
          [
            ["implementation", undefined, undefined],
            ["implementation", { model: "gpt-5.4" }, undefined],
            ["review", undefined, undefined],
            // A reviewer named by account runs there, though a setting picks it with Auto.
            [
              "review",
              { providerInstanceId: claudeInstanceId, model: "claude-opus" },
              newPartReason,
            ],
            // Given options go with the role's Auto pick, or run on the reviewer's account.
            ["implementation", { options: { effort: "max" } }, undefined],
            [
              "review",
              {
                providerInstanceId: claudeInstanceId,
                model: "claude-opus",
                options: { effort: "max" },
              },
              undefined,
            ],
            ["research", { options: { effort: "max" } }, undefined],
            ["design", undefined, undefined],
          ] as const
        ).entries()) {
          yield* service.delegateTask(scope, {
            task: "Do the work.",
            role,
            ...(target === undefined ? {} : { target: yield* decodeTarget(target) }),
            ...(newReviewPart === undefined ? {} : { newReviewPart }),
            mode: "async",
            clientRequestId: `${role}:${index}`,
          });
        }
        // A named account checks the options before the task starts; Auto's router checks them at dispatch.
        const rejected = yield* service
          .delegateTask(scope, {
            task: "Do the work.",
            role: "review",
            target: yield* decodeTarget({
              providerInstanceId: claudeInstanceId,
              model: "claude-opus",
              options: { effort: "turbo" },
            }),
            mode: "async",
            clientRequestId: "implementation:rejected",
          })
          .pipe(Effect.flip);
        assert.equal(rejected.code, "invalid_request");
        assert.deepEqual(
          commands.map((command) => command.modelSelection),
          [
            { instanceId: claudeInstanceId, model: "claude-opus", quotaAwareAuto: true },
            // A model the agent names wins over the role's.
            { instanceId: codexInstanceId, model: "gpt-5.4" },
            { instanceId: codexInstanceId, model: "gpt-5.4" },
            { instanceId: claudeInstanceId, model: "claude-opus" },
            // Auto keeps given options and routes only to a model that offers them.
            {
              instanceId: claudeInstanceId,
              model: "claude-opus",
              options: [maxEffort],
              quotaAwareAuto: true,
            },
            { instanceId: claudeInstanceId, model: "claude-opus", options: [maxEffort] },
            { instanceId: codexInstanceId, model: "gpt-5.4", options: [maxEffort] },
            { instanceId: codexInstanceId, model: "gpt-5.4" },
          ],
        );
        // Only a review task asks its parent to count it.
        assert.deepEqual(
          commands.map((command) => command.review),
          [undefined, undefined, {}, { newPartReason }, undefined, {}, undefined, undefined],
        );
        const misplaced = yield* service
          .delegateTask(scope, {
            task: "Do the work.",
            role: "implementation",
            newReviewPart: newPartReason,
            mode: "async",
          })
          .pipe(Effect.flip);
        assert.equal(misplaced.code, "invalid_request");
        const refused = yield* service
          .delegateTask(scope, {
            task: "Round 4.",
            role: "review",
            mode: "async",
            clientRequestId: "review:round-4",
          })
          .pipe(Effect.flip);
        assert.equal(refused.code, "review_round_limit");
        assert.include(refused.message, "~/.agents/rules/review.md");
        assert.equal(commands.length, 8);
        // A review role that only the workflow declares counts the same way and meets the same limit.
        const declaredReview = (participant: string, task: string) =>
          decodeDelegateInput({
            task,
            mode: "async",
            clientRequestId: `declared:${participant}`,
            workflowParticipation: {
              participant,
              rounds: [{ id: "one", participants: [{ id: participant, role: "review" }] }],
            },
          });
        yield* service.delegateTask(scope, yield* declaredReview("critic", "Do the work."));
        assert.deepEqual(commands.at(-1)?.review, {});
        const declaredRefused = yield* service
          .delegateTask(scope, yield* declaredReview("late-critic", "Round 4."))
          .pipe(Effect.flip);
        assert.equal(declaredRefused.code, "review_round_limit");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  // Auto would pick the child's provider, account and options again, so a child that names any of them runs as named.
  it.effect("runs a child of an Auto parent as its target names, and on Auto only when asked", () =>
    Effect.gen(function* () {
      const claudeInstanceId = ProviderInstanceId.make("claude_work");
      const commands: Array<{ readonly modelSelection?: unknown }> = [];
      const task = {
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        providerInstanceId: claudeInstanceId,
        model: "claude-opus",
        status: "running",
        result: null,
      };
      const parentSelection = {
        instanceId: claudeInstanceId,
        model: "claude-opus",
        quotaAwareAuto: true,
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          previewQuotaRoute: () =>
            Effect.succeed({
              kind: "ready" as const,
              selection: { instanceId: claudeInstanceId, model: "claude-opus" },
              driver: ProviderDriverKind.make("claudeAgent"),
              entitlement: null,
              onCredits: false,
            }),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(commands.length > 0 ? [task] : [], parentSelection)
                : childProjection,
            ),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command as { readonly modelSelection?: unknown });
              return {
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
              } as never;
            }),
        }),
        ServerSettings.layerTest({
          providerInstances: {
            [claudeInstanceId]: { driver: ProviderDriverKind.make("claudeAgent") },
            [codexInstanceId]: { driver: ProviderDriverKind.make("codex") },
          },
        }),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-opus",
            modelCapabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  options: [{ id: "high", label: "High" }],
                },
              ],
            },
          }),
        ]),
        adapterRegistryLayer([codexInstanceId, claudeInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const delegate = (
          clientRequestId: string,
          request: { readonly auto?: boolean; readonly target?: Record<string, unknown> },
        ) =>
          Effect.gen(function* () {
            return yield* service.delegateTask(scope, {
              task: "Review the diff.",
              role: "review",
              ...(request.auto === undefined ? {} : { auto: request.auto }),
              ...(request.target === undefined
                ? {}
                : { target: yield* decodeTarget(request.target).pipe(Effect.orDie) }),
              mode: "async",
              clientRequestId,
            });
          });
        yield* delegate("inherit", {});
        yield* delegate("account", {
          target: { providerInstanceId: claudeInstanceId, model: "claude-opus" },
        });
        yield* delegate("options", { target: { options: { effort: "high" } } });
        yield* delegate("auto", { auto: true });
        yield* delegate("pinned", { auto: false });
        assert.deepEqual(
          commands.map((command) => command.modelSelection),
          [
            // A parent with no Auto route of its own hands its child the account it shows.
            { instanceId: claudeInstanceId, model: "claude-opus" },
            {
              instanceId: claudeInstanceId,
              model: "claude-opus",
              options: [{ id: "effort", value: "high" }],
            },
            {
              instanceId: claudeInstanceId,
              model: "claude-opus",
              options: [{ id: "effort", value: "high" }],
            },
            { instanceId: codexInstanceId, model: "gpt-5.4", quotaAwareAuto: true },
            {
              instanceId: claudeInstanceId,
              model: "claude-opus",
              options: [{ id: "effort", value: "high" }],
            },
          ],
        );

        const both = yield* delegate("both", {
          auto: true,
          target: { providerInstanceId: claudeInstanceId },
        }).pipe(Effect.flip);
        assert.equal(both.code, "invalid_request");
        assert.equal(commands.length, 5);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))));
    }),
  );

  it.effect(
    "previews a quota-aware reviewer under assignment isolation among Claude accounts and leaves the pick to dispatch",
    () =>
      Effect.gen(function* () {
        const claudeInstanceId = ProviderInstanceId.make("claude_work");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const codexDriver = ProviderDriverKind.make("codex");
        const commands: Array<{ readonly modelSelection?: unknown }> = [];
        const previewed: Array<{ readonly runtimeMode?: unknown; readonly codex: boolean }> = [];
        let ready = true;
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: claudeInstanceId,
          model: "claude-opus",
          status: "running",
          result: null,
        };
        const providers = [
          providerSnapshot({ instanceId: codexInstanceId, driver: codexDriver, model: "gpt-5.4" }),
          providerSnapshot({
            instanceId: claudeInstanceId,
            driver: claudeDriver,
            model: "claude-opus",
            modelCapabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  options: [{ id: "high", label: "High" }],
                },
              ],
            },
          }),
        ];
        const pick = { instanceId: claudeInstanceId, model: "claude-opus" };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [])
                  : childProjection,
              ),
            previewQuotaRoute: (request) =>
              Effect.sync(() => {
                previewed.push({
                  runtimeMode: request.runtimeMode,
                  codex: request.accepts(providers[0]!, {
                    instanceId: codexInstanceId,
                    model: "gpt-5.4",
                  }),
                });
                // As AutoQuotaRouting, a profile that lacks a required option is not a route.
                const offered = (request.requiredOptions ?? []).every(
                  (option) => option.id === "effort",
                );
                return ready && offered
                  ? {
                      kind: "ready" as const,
                      selection: {
                        ...pick,
                        ...(request.requiredOptions === undefined
                          ? {}
                          : { options: request.requiredOptions }),
                        quotaAwareAuto: true,
                      },
                      driver: claudeDriver,
                      entitlement: null,
                      onCredits: false,
                    }
                  : { kind: "unknown" as const };
              }),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command as { readonly modelSelection?: unknown });
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [claudeInstanceId]: { driver: claudeDriver },
              [codexInstanceId]: { driver: codexDriver },
            },
            delegatedTaskModelSelections: {
              review: {
                instanceId: codexInstanceId,
                model: "gpt-5.4",
                quotaAwareAuto: true,
              },
            },
          }),
          providerRegistryLayer(providers),
          adapterRegistryLayer([codexInstanceId, claudeInstanceId]),
          Layer.mock(ReviewAssignmentRegistry.ReviewAssignmentRegistry)({
            isRegistered: () => Effect.succeed(true),
          }),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const review = (
            clientRequestId: string,
            options?: ReadonlyArray<{ readonly id: string; readonly value: string }>,
          ) =>
            service.delegateTask(scope, {
              task: "Review the diff.",
              role: "review",
              isolation: { type: "assignment", handle: "assignment-1" },
              ...(options === undefined ? {} : { target: { options } }),
              mode: "async",
              clientRequestId,
            });
          yield* review("restricted-ready");
          const effort = [{ id: "effort", value: "high" }];
          yield* review("restricted-effort", effort);
          // Dispatch picks the account in its admission permit, among Claude ones only.
          const standIn = { instanceId: codexInstanceId, model: "gpt-5.4", quotaAwareAuto: true };
          assert.deepEqual(
            commands.map((command) => command.modelSelection),
            [standIn, { ...standIn, options: effort }],
          );
          const badOption = yield* review("restricted-bad-option", [
            { id: "reasoningEffort", value: "xhigh" },
          ]).pipe(Effect.flip);
          assert.equal(badOption.code, "restricted_review_unsupported");
          assert.include(badOption.message, "that offers the requested options");
          ready = false;
          const refused = yield* review("restricted-unknown").pipe(Effect.flip);
          assert.equal(refused.code, "restricted_review_unsupported");
          assert.notInclude(refused.message, "requested options");
          assert.equal(commands.length, 2);
          assert.deepEqual(
            previewed.map((entry) => entry.runtimeMode),
            Array(previewed.length).fill("approval-required"),
          );
          assert.isFalse(previewed.some((entry) => entry.codex));
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))));
      }),
  );

  it.effect(
    "leaves a role set to Auto to the quota router, and runs auto:false on the parent's model",
    () =>
      Effect.gen(function* () {
        const claudeInstanceId = ProviderInstanceId.make("claude_work");
        const commands: Array<{ readonly modelSelection?: unknown }> = [];
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
          status: "running",
          result: null,
        };
        const parentSelection = { instanceId: claudeInstanceId, model: "claude-opus" };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            previewQuotaRoute: () =>
              Effect.succeed({
                kind: "ready" as const,
                selection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                driver: ProviderDriverKind.make("codex"),
                entitlement: null,
                onCredits: false,
              }),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [], parentSelection)
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command as { readonly modelSelection?: unknown });
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [claudeInstanceId]: { driver: ProviderDriverKind.make("claudeAgent") },
              [codexInstanceId]: { driver: ProviderDriverKind.make("codex") },
            },
            // Saved while its account was signed in; the account is gone now.
            delegatedTaskModelSelections: {
              review: {
                instanceId: ProviderInstanceId.make("claude_removed"),
                model: "claude-opus",
                quotaAwareAuto: true,
              },
            },
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            providerSnapshot({
              instanceId: claudeInstanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-opus",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId, claudeInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const delegate = (clientRequestId: string, auto?: boolean) =>
            service.delegateTask(scope, {
              task: "Review the diff.",
              role: "review",
              ...(auto === undefined ? {} : { auto }),
              mode: "async",
              clientRequestId,
            });
          yield* delegate("auto");
          yield* delegate("pinned", false);
          assert.deepEqual(
            commands.map((command) => command.modelSelection),
            [
              {
                instanceId: ProviderInstanceId.make("claude_removed"),
                model: "claude-opus",
                quotaAwareAuto: true,
              },
              parentSelection,
            ],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))));
      }),
  );

  it.effect.each(
    (["review", "workflow seat"] as const).flatMap((kind) => [
      { kind, parent: "has no Auto route", owner: false, quotaAware: false },
      {
        kind,
        parent: "is on a later turn of a quota-aware Auto thread",
        owner: true,
        quotaAware: true,
      },
    ]),
  )(
    "a $kind from a parent that $parent runs quota-aware Auto: $quotaAware",
    ({ kind, owner, quotaAware }) =>
      Effect.gen(function* () {
        const commands: Array<{ readonly modelSelection?: ModelSelection }> = [];
        const parentSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
          status: "running",
          result: null,
        };
        const parent = (subagents: ReadonlyArray<unknown>) => {
          const projection = parentProjection(subagents, parentSelection);
          // Only the run that started the thread carries its route; later turns name its owner.
          return {
            ...projection,
            thread: {
              ...projection.thread,
              ...(owner ? { autoRouteOwnerRunId: RunId.make("run:mcp-parent:first") } : {}),
            },
          } as OrchestrationV2ThreadProjection;
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parent(commands.length > 0 ? [task] : [])
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command as { readonly modelSelection?: ModelSelection });
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            providerInstances: { [codexInstanceId]: { driver: ProviderDriverKind.make("codex") } },
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* service.delegateTask(
            scope,
            kind === "review"
              ? {
                  task: "Review the diff.",
                  role: "review",
                  mode: "async",
                  clientRequestId: "later-turn-review",
                }
              : // The parent's own route would ignore the seat's targets.
                yield* decodeDelegateInput({
                  task: "Build the change.",
                  mode: "async",
                  clientRequestId: "later-turn-seat",
                  workflowParticipation: {
                    participant: "builder",
                    rounds: [{ id: "one", participants: [{ id: "builder" }] }],
                  },
                }),
          );
          assert.strictEqual(commands[0]?.modelSelection?.quotaAwareAuto === true, quotaAware);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))));
      }),
  );

  it.effect(
    "forwards routing constraints with an Auto delegation, and a named target runs as named",
    () =>
      Effect.gen(function* () {
        const claudeInstanceId = ProviderInstanceId.make("claude_work");
        const commands: Array<{
          readonly modelSelection?: unknown;
          readonly degradedReason?: unknown;
          readonly routingConstraints?: unknown;
        }> = [];
        const claudeModels: ServerProvider["models"] = [
          {
            slug: "claude-opus-5-5",
            name: "Claude Opus 5.5",
            aliases: ["primary"],
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "ultra", label: "Ultra" },
                  ],
                },
              ],
            },
          },
          {
            slug: "claude-sonnet-5-5",
            name: "Claude Sonnet 5.5",
            isDefault: true,
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            },
          },
        ];
        const codexModels: ServerProvider["models"] = [
          {
            slug: "gpt-6.2-astra",
            name: "GPT 6.2 Astra",
            aliases: ["primary"],
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "XHigh" },
                  ],
                },
              ],
            },
          },
          {
            slug: "gpt-6.2-sol",
            name: "GPT 6.2 Sol",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            },
          },
        ];
        const providers = (): ReadonlyArray<ServerProvider> => [
          {
            ...providerSnapshot({
              instanceId: claudeInstanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-opus-5-5",
            }),
            models: claudeModels,
          },
          {
            ...providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-6.2-astra",
            }),
            models: codexModels,
          },
        ];
        const dispatchedTasks: Array<{
          readonly id: typeof taskId;
          readonly threadId: typeof parentThreadId;
          readonly origin: "app_owned";
          readonly childThreadId: typeof childThreadId;
          readonly providerInstanceId: ProviderInstanceId;
          readonly model: string;
          readonly degradedReason?: "no-dissimilar-provider-available";
          readonly status: "running";
          readonly result: null;
        }> = [];
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            previewQuotaRoute: () =>
              Effect.succeed({
                kind: "ready" as const,
                selection: { instanceId: claudeInstanceId, model: "claude-opus-5-5" },
                driver: ProviderDriverKind.make("claudeAgent"),
                entitlement: null,
                onCredits: false,
              }),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(dispatchedTasks.slice(-1))
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                const payload = command as {
                  readonly modelSelection: ModelSelection;
                  readonly degradedReason?: "no-dissimilar-provider-available";
                };
                commands.push(payload);
                const taskRecord = {
                  id: taskId,
                  threadId: parentThreadId,
                  origin: "app_owned" as const,
                  childThreadId,
                  providerInstanceId: payload.modelSelection.instanceId,
                  model: payload.modelSelection.model,
                  ...(payload.degradedReason === undefined
                    ? {}
                    : { degradedReason: payload.degradedReason }),
                  status: "running" as const,
                  result: null,
                };
                dispatchedTasks.push(taskRecord);
                return {
                  sequence: commands.length,
                  storedEvents: [{ event: { type: "subagent.updated", payload: taskRecord } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [claudeInstanceId]: { driver: ProviderDriverKind.make("claudeAgent") },
              [codexInstanceId]: { driver: ProviderDriverKind.make("codex") },
            },
            providerInstanceFailoverOrder: [claudeInstanceId, codexInstanceId],
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => providers()),
          }),
          adapterRegistryLayer([claudeInstanceId, codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const routing = { capabilityTier: "fast" as const, excludeVendorFamily: "anthropic" };
          yield* service.delegateTask(scope, {
            task: "Review the authentication change.",
            auto: true,
            routing,
            mode: "async",
            clientRequestId: "routing-auto",
          });
          const auto = commands.at(-1);
          assert.strictEqual(
            (auto?.modelSelection as ModelSelection | undefined)?.quotaAwareAuto,
            true,
          );
          assert.deepEqual(auto?.routingConstraints, routing);

          const pinnedRes = yield* service.delegateTask(scope, {
            task: "git status",
            target: yield* decodeTarget({
              providerInstanceId: claudeInstanceId,
              model: "claude-opus-5-5",
            }),
            routing,
            mode: "async",
            clientRequestId: "routing-pinned",
          });
          assert.equal(pinnedRes.providerInstanceId, claudeInstanceId);
          assert.equal(pinnedRes.model, "claude-opus-5-5");
          assert.deepEqual(commands.at(-1)?.modelSelection, {
            instanceId: claudeInstanceId,
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "medium" }],
          });
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))));
      }),
  );

  it.effect(
    "AB#7422: a review keeps explicit and configured role targets, and a review subagent cannot delegate another review",
    () =>
      Effect.gen(function* () {
        const antigravityId = ProviderInstanceId.make("antigravity_neon");
        const claudeId = ProviderInstanceId.make("claude_opus");
        const codexId = ProviderInstanceId.make("codex_astra");
        const customId = ProviderInstanceId.make("custom_fourth");
        const makeModel = (
          slug: string,
          name: string,
          options: ReadonlyArray<{ id: string; label: string; values: ReadonlyArray<string> }> = [],
        ): ServerProvider["models"][number] => ({
          slug,
          name,
          aliases: [],
          isCustom: false,
          isDefault: true,
          capabilities:
            options.length === 0
              ? null
              : {
                  optionDescriptors: options.map((opt) => ({
                    id: opt.id,
                    label: opt.label,
                    type: "select" as const,
                    options: opt.values.map((v) => ({ id: v, label: v })),
                  })),
                },
        });
        const activeParentSelection: ModelSelection = {
          instanceId: antigravityId,
          model: "gemini-4-neon",
          quotaAwareAuto: true,
        };
        let roleReviewSelection: ModelSelection | undefined = undefined;
        let callerIsReviewSubagent = false;

        const buildProviders = (): ReadonlyArray<ServerProvider> => {
          const available = {
            checkedAt: "2026-11-30T00:00:00.000Z",
            usageAllowed: true,
            windows: [
              {
                id: "weekly",
                kind: "weekly" as const,
                label: "Weekly",
                usedPercent: 10,
                resetsAt: "2026-12-07T00:00:00.000Z",
              },
            ],
          };
          return [
            {
              ...providerSnapshot({
                instanceId: antigravityId,
                driver: ProviderDriverKind.make("antigravity"),
                model: "gemini-4-neon",
              }),
              models: [
                makeModel("gemini-4-neon", "Gemini 4 Neon", [
                  { id: "effort", label: "Effort", values: ["medium", "high"] },
                ]),
              ],
              auth: { status: "authenticated", funding: "included" },
              usageLimits: available,
            },
            {
              ...providerSnapshot({
                instanceId: claudeId,
                driver: ProviderDriverKind.make("claudeAgent"),
                model: "claude-opus-4-6",
              }),
              models: [
                makeModel("claude-opus-4-6", "Claude Opus 4.6", [
                  { id: "effort", label: "Effort", values: ["medium", "high", "max"] },
                ]),
              ],
              auth: { status: "authenticated", funding: "included" },
              usageLimits: available,
            },
            {
              ...providerSnapshot({
                instanceId: codexId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
              models: [
                makeModel("gpt-5.4", "GPT-5.4", [
                  {
                    id: "reasoningEffort",
                    label: "Reasoning",
                    values: ["medium", "high", "xhigh"],
                  },
                ]),
              ],
              auth: { status: "authenticated", funding: "included" },
              usageLimits: available,
            },
            {
              ...providerSnapshot({
                instanceId: customId,
                driver: ProviderDriverKind.make("cursor"),
                model: "cursor-basic-1",
              }),
              // Limited-capability 4th driver: no effort/reasoning options, still eligible for general review.
              models: [makeModel("cursor-basic-1", "Cursor Basic 1")],
              auth: { status: "authenticated", funding: "included" },
              usageLimits: available,
            },
          ];
        };

        const commands: Array<{ readonly modelSelection: ModelSelection }> = [];
        const dispatchedTasks: Array<{
          readonly id: typeof taskId;
          readonly threadId: typeof parentThreadId;
          readonly origin: "app_owned";
          readonly childThreadId: typeof childThreadId;
          readonly providerInstanceId: ProviderInstanceId;
          readonly model: string;
          readonly role: "review";
          readonly status: "running";
          readonly result: null;
        }> = [];
        const grandparentThreadId = ThreadId.make("thread-grandparent-review");
        const shared = Layer.mergeAll(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => buildProviders()),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [antigravityId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
              [claudeId]: { driver: ProviderDriverKind.make("claudeAgent") },
              [codexId]: { driver: ProviderDriverKind.make("codex") },
              [customId]: { driver: ProviderDriverKind.make("cursor"), enabled: true },
            },
            providerInstanceFailoverOrder: [antigravityId, claudeId, codexId, customId],
            defaultModelSelection: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              quotaAwareAuto: true,
            },
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
          }),
        );
        const settingsLayer = Layer.mock(ServerSettings.ServerSettingsService)({
          subscribeChanges: Effect.succeed(Stream.empty),
          getSettings: Effect.sync(() => ({
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [antigravityId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
              [claudeId]: { driver: ProviderDriverKind.make("claudeAgent") },
              [codexId]: { driver: ProviderDriverKind.make("codex") },
              [customId]: { driver: ProviderDriverKind.make("cursor"), enabled: true },
            },
            providerInstanceFailoverOrder: [antigravityId, claudeId, codexId, customId],
            defaultModelSelection: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              quotaAwareAuto: true,
            },
            delegatedTaskModelSelections:
              roleReviewSelection === undefined ? {} : { review: roleReviewSelection },
          })),
        });
        const dependencies = Layer.mergeAll(
          shared,
          settingsLayer,
          AccountRouting.layer.pipe(
            Layer.provide(
              Layer.mergeAll(shared, settingsLayer, Layer.mock(ProviderMcp.ProviderMcp)({})),
            ),
          ),
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.sync(() => {
                if (threadId === grandparentThreadId) {
                  return parentProjection([
                    {
                      id: taskId,
                      threadId: grandparentThreadId,
                      origin: "app_owned" as const,
                      childThreadId: parentThreadId,
                      providerInstanceId: claudeId,
                      model: "claude-opus-4-6",
                      status: "running" as const,
                      result: null,
                    },
                  ]);
                }
                if (threadId === parentThreadId) {
                  const baseProj = parentProjection(dispatchedTasks.slice(-1));
                  return {
                    ...baseProj,
                    thread: {
                      ...baseProj.thread,
                      providerInstanceId: activeParentSelection.instanceId,
                      modelSelection: activeParentSelection,
                      ...(callerIsReviewSubagent ? { tags: ["review"] } : {}),
                      lineage: callerIsReviewSubagent
                        ? {
                            parentThreadId: grandparentThreadId,
                            relationshipToParent: "subagent" as const,
                            rootThreadId: grandparentThreadId,
                          }
                        : baseProj.thread.lineage,
                    },
                  };
                }
                return childProjection;
              }),
            dispatch: (command) =>
              Effect.sync(() => {
                const payload = command as { readonly modelSelection: ModelSelection };
                commands.push(payload);
                const taskRecord = {
                  id: taskId,
                  threadId: parentThreadId,
                  origin: "app_owned" as const,
                  childThreadId,
                  providerInstanceId: payload.modelSelection.instanceId,
                  model: payload.modelSelection.model,
                  role: "review" as const,
                  status: "running" as const,
                  result: null,
                };
                dispatchedTasks.push(taskRecord);
                return {
                  sequence: commands.length,
                  storedEvents: [{ event: { type: "subagent.updated", payload: taskRecord } }],
                } as never;
              }),
          }),
          adapterRegistryLayer([antigravityId, claudeId, codexId, customId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;

          // 1. An explicit reviewer target is binding.
          const explicitReview = yield* service.delegateTask(scope, {
            task: "Review explicitly on Neon.",
            role: "review",
            target: yield* decodeTarget({
              providerInstanceId: antigravityId,
              model: "gemini-4-neon",
            }),
            mode: "async",
            clientRequestId: "ab7422-explicit-target",
          });
          assert.equal(explicitReview.providerInstanceId, antigravityId);

          // 2. A configured role target is binding.
          roleReviewSelection = {
            instanceId: antigravityId,
            model: "gemini-4-neon",
          };
          const configuredRoleReview = yield* service.delegateTask(scope, {
            task: "Review using configured role target.",
            role: "review",
            mode: "async",
            clientRequestId: "ab7422-configured-role",
          });
          assert.equal(configuredRoleReview.providerInstanceId, antigravityId);
          roleReviewSelection = undefined;

          // 3. A review subagent cannot delegate another review.
          callerIsReviewSubagent = true;
          const recursiveError = yield* service
            .delegateTask(scope, {
              task: "Review the review.",
              role: "review",
              mode: "async",
              clientRequestId: "ab7422-recursive-review",
            })
            .pipe(Effect.flip);
          assert.equal(recursiveError.code, "invalid_request");
          assert.include(recursiveError.message, "recursively delegate another review");

          // 4. Nor through a review role only its workflow declares.
          const declaredRecursiveError = yield* service
            .delegateTask(
              scope,
              yield* decodeDelegateInput({
                task: "Review the review as a declared critic.",
                mode: "async",
                clientRequestId: "ab7422-recursive-declared-review",
                workflowParticipation: {
                  participant: "critic",
                  rounds: [{ id: "one", participants: [{ id: "critic", role: "review" }] }],
                },
              }),
            )
            .pipe(Effect.flip);
          assert.equal(declaredRecursiveError.code, "invalid_request");
          assert.include(declaredRecursiveError.message, "recursively delegate another review");
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))));
      }),
  );

  it.effect(
    "routes delegates off an interactive parent's allowBackground: false account and refuses if no background-allowed account exists",
    () =>
      Effect.gen(function* () {
        const reservedId = ProviderInstanceId.make("claude_reserved");
        const allowedId = ProviderInstanceId.make("claude_background");
        const commands: Array<{ readonly modelSelection?: unknown }> = [];
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: allowedId,
          model: "claude-opus",
          status: "running",
          result: null,
        };
        const parentSelection = { instanceId: reservedId, model: "claude-opus" };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [], parentSelection)
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command as { readonly modelSelection?: unknown });
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [reservedId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                allowBackground: false,
              },
              [allowedId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
              },
            },
            providerInstanceFailoverOrder: [reservedId, allowedId],
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: reservedId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-opus",
            }),
            providerSnapshot({
              instanceId: allowedId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-opus",
            }),
          ]),
          adapterRegistryLayer([reservedId, allowedId]),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeedNone,
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const settings = yield* ServerSettings.ServerSettingsService;

          // Interactive parent on reservedId omits target -> routed onto allowedId.
          yield* service.delegateTask(scope, {
            task: "Check implementation.",
            role: "implementation",
            mode: "async",
            clientRequestId: "firewall:reroute",
          });
          assert.deepEqual(
            commands.map((command) => command.modelSelection),
            [{ instanceId: allowedId, model: "claude-opus" }],
          );

          // Explicit target naming the reserved account is refused.
          const explicitRefused = yield* service
            .delegateTask(scope, {
              task: "Check implementation.",
              role: "implementation",
              target: yield* decodeTarget({
                providerInstanceId: reservedId,
                model: "claude-opus",
              }),
              mode: "async",
              clientRequestId: "firewall:explicit",
            })
            .pipe(Effect.flip);
          assert.equal(explicitRefused.code, "provider_unavailable");
          assert.include(explicitRefused.message, "interactive chats only");

          // With the only background account disabled, inherited delegation fails rather than touching reservedId.
          yield* settings.updateSettings({
            providerInstances: {
              [reservedId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                allowBackground: false,
              },
              [allowedId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: false,
              },
            },
          });
          const noBackground = yield* service
            .delegateTask(scope, {
              task: "Check implementation.",
              role: "implementation",
              mode: "async",
              clientRequestId: "firewall:none",
            })
            .pipe(Effect.flip);
          assert.equal(noBackground.code, "provider_unavailable");
          assert.equal(commands.length, 1);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))));
      }),
  );

  it.effect(
    "creates a thread in Auto on auto:true, and none while the quota router has no route",
    () =>
      Effect.gen(function* () {
        const claudeInstanceId = ProviderInstanceId.make("claude_work");
        const created: Array<ModelSelection> = [];
        let routeReady = true;
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            previewQuotaRoute: () =>
              Effect.succeed(
                routeReady
                  ? {
                      kind: "ready" as const,
                      selection: { instanceId: claudeInstanceId, model: "claude-opus" },
                      driver: ProviderDriverKind.make("claudeAgent"),
                      entitlement: null,
                      onCredits: false,
                    }
                  : { kind: "unknown" as const },
              ),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection([])
                  : ({
                      ...childProjection,
                      thread: { ...childProjection.thread, modelSelection: created.at(-1) },
                    } as unknown as OrchestrationV2ThreadProjection),
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                if (command.type === "thread.create") created.push(command.modelSelection);
                return { sequence: 1, storedEvents: [] } as never;
              }),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [claudeInstanceId]: { driver: ProviderDriverKind.make("claudeAgent") },
            },
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            providerSnapshot({
              instanceId: claudeInstanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-opus",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId, claudeInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.createThreads(scope, {
            threads: [{ title: "Auto" }, { title: "Auto", auto: true }],
            clientRequestId: "auto",
          });
          assert.deepEqual(created, [
            { instanceId: codexInstanceId, model: "gpt-5.4" },
            { instanceId: codexInstanceId, model: "gpt-5.4", quotaAwareAuto: true },
          ]);
          assert.equal(result.threads[1]?.providerInstanceId, codexInstanceId);

          const both = yield* service
            .createThreads(scope, {
              threads: [{ auto: true, target: { model: "gpt-5.4" } }],
              clientRequestId: "both",
            })
            .pipe(Effect.flip);
          assert.equal(both.code, "invalid_request");

          const options = [{ id: "reasoningEffort", value: "xhigh" }];
          yield* service.createThreads(scope, {
            threads: [{ title: "Quota-aware Auto", auto: true, target: { options } }],
            clientRequestId: "fresh-canary",
          });
          assert.strictEqual(created.at(-1)?.quotaAwareAuto, true);
          assert.deepEqual(created.at(-1)?.options, options);
          routeReady = false;
          const count = created.length;
          const unroutable = yield* service
            .createThreads(scope, { threads: [{ auto: true }], clientRequestId: "no-route" })
            .pipe(Effect.flip);
          assert.equal(unroutable.code, "auto_mode_unavailable");
          assert.include(unroutable.message, "The thread was not created.");
          assert.equal(created.length, count);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))));
      }),
  );

  it.effect("keeps a quota-aware role at a linked destination for the quota router", () =>
    Effect.gen(function* () {
      const codexDriver = ProviderDriverKind.make("codex");
      const review = {
        instanceId: ProviderInstanceId.make("codex_placeholder"),
        model: "gpt-5.4",
        quotaAwareAuto: true,
      };
      const resolve = (input: {
        readonly auto?: false;
        readonly explicitOptions?: ReadonlyArray<{ readonly id: string; readonly value: string }>;
      }) =>
        OrchestratorMcpService.resolveLinkedDelegatedTaskModel({
          role: "review",
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: { [codexInstanceId]: { driver: codexDriver } },
            delegatedTaskModelSelections: { review },
          },
          projectId,
          providers: [
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: codexDriver,
              model: "gpt-5.4",
            }),
          ],
          adapterIds: [codexInstanceId],
          ...(input.auto === undefined ? {} : { auto: input.auto }),
          ...(input.explicitOptions === undefined
            ? {}
            : { explicitOptions: input.explicitOptions }),
        });
      const options = [{ id: "reasoningEffort", value: "xhigh" }];
      assert.deepEqual(yield* resolve({}), review);
      assert.deepEqual(yield* resolve({ explicitOptions: options }), { ...review, options });
      assert.isUndefined(yield* resolve({ auto: false }));
    }),
  );

  it.effect("launches a linked Auto profile only while its accepted allowance still holds", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:linked-launch");
      const codexDriver = ProviderDriverKind.make("codex");
      const profile = { instanceId: codexInstanceId, model: "gpt-5.4", quotaAwareAuto: true };
      const receipt = { entitlement: "verified-workspace", onCredits: false } as const;
      const launcher = ThreadId.make("thread:linked-launcher");
      const requesters: Array<ThreadId | undefined> = [];
      const launch = (proof: string, launchedThread: ThreadId | null = threadId) =>
        OrchestratorMcpService.requireAccountWithRoom(
          {
            selection: { ...profile, quotaBinding: { driver: codexDriver, proof } },
            projectId,
            requesterThreadId: launcher,
            ...(launchedThread === null ? {} : { threadId: launchedThread }),
          },
          Option.none(),
          (request) =>
            Effect.sync(() => requesters.push(request.requesterThreadId)).pipe(
              Effect.as({
                kind: "ready" as const,
                selection: profile,
                driver: codexDriver,
                ...receipt,
              }),
            ),
        );
      const proof = linkedQuotaProof(projectId, threadId, receipt);
      yield* launch(proof);
      const otherPayer = linkedQuotaProof(projectId, threadId, {
        entitlement: "previous-workspace",
        onCredits: false,
      });
      for (const refused of [launch(otherPayer), launch(proof, null)]) {
        const error = yield* refused.pipe(Effect.flip);
        assert.strictEqual(error.code, "auto_mode_unavailable");
        assert.include(error.message, "The thread was not created.");
      }
      // The launched thread routes as itself; only a launch with no thread of its own asks as the launcher.
      assert.deepEqual(requesters, [threadId, threadId, launcher]);
    }),
  );

  it.effect(
    "never picks a pay-per-use account for driver-only delegation when no plan account can run",
    () =>
      Effect.gen(function* () {
        const paidClaudeId = ProviderInstanceId.make("claude_api");
        const commands: Array<{ readonly modelSelection?: unknown }> = [];
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command as { readonly modelSelection?: unknown });
                return { sequence: 1, storedEvents: [] } as never;
              }),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [codexInstanceId]: { driver: ProviderDriverKind.make("codex") },
              [paidClaudeId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                config: { billingKind: "payPerUse" },
              },
            },
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            {
              ...providerSnapshot({
                instanceId: paidClaudeId,
                driver: ProviderDriverKind.make("claudeAgent"),
                model: "claude-opus",
              }),
              billingKind: "payPerUse" as const,
              payPerUse: {
                balanceState: "available" as const,
                linkedPlanInstanceId: ProviderInstanceId.make("claudeAgent"),
                grantUsd: 200,
                meteringStartedAt: "2026-11-01T00:00:00.000Z",
                unpricedUsage: false,
                cycleStart: "2026-11-01T00:00:00.000Z",
                cycleEnd: "2026-12-01T00:00:00.000Z",
                estimatedRemainingUsd: 190,
                checkedAt: "2026-11-08T00:00:00.000Z",
                spendUsd: 10,
                spendSource: "metered" as const,
              },
            },
          ]),
          adapterRegistryLayer([codexInstanceId, paidClaudeId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const refused = yield* service
            .delegateTask(scope, {
              task: "Review with Claude.",
              role: "review",
              target: yield* decodeTarget({ driverKind: "claudeAgent" }).pipe(Effect.orDie),
              mode: "async",
              clientRequestId: "driver-only-skips-pay-per-use",
            })
            .pipe(Effect.flip);
          assert.equal(refused.code, "provider_unavailable");
          assert.equal(commands.length, 0);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provideMerge(dependencies))));
      }),
  );

  it.effect(
    "reports the dispatch cause instead of the generic wrapper when interrupting fails",
    () =>
      Effect.gen(function* () {
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
            interruptThread: (input) =>
              Effect.fail(
                new OrchestratorDispatchError({
                  commandId: input.commandId,
                  commandType: "thread.interrupt",
                  cause: new Error("refused by the orchestrator"),
                }) as never,
              ),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const error = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service
            .interruptThread(scope, {
              threadId: parentThreadId,
              clientRequestId: "interrupt-dispatch-cause",
            })
            .pipe(Effect.flip);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
        assert.equal(error.code, "orchestration_error");
        assert.equal(
          error.message,
          `Unable to interrupt thread ${parentThreadId}: refused by the orchestrator`,
        );
      }),
  );

  it.effect(
    "a push of the saved tracking ref past a review's HEAD stops only that review, ignoring already-ahead unchanged refs and other remotes",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcp-pushed-past-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
        );
        const work = NodePath.join(root, "work");
        const run = (cwd: string, ...args: ReadonlyArray<string>) =>
          NodeChildProcess.execFileSync(
            "git",
            ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args],
            { cwd, encoding: "utf8" },
          );
        run(root, "init", "-q", "--bare", "origin.git");
        run(root, "init", "-q", "--bare", "fork.git");
        run(root, "init", "-q", "-b", "cs/work", work);
        run(work, "commit", "-q", "--allow-empty", "-m", "first");
        run(work, "remote", "add", "origin", NodePath.join(root, "origin.git"));
        run(work, "remote", "add", "fork", NodePath.join(root, "fork.git"));
        run(work, "push", "-q", "-u", "origin", "cs/work");
        const oldHead = run(work, "rev-parse", "HEAD").trim();

        // Branch whose remote is ALREADY ahead before the review starts (unchanged must NOT cancel).
        run(work, "checkout", "-q", "-b", "cs/ahead");
        run(work, "commit", "-q", "--allow-empty", "-m", "already-pushed");
        const alreadyAheadTip = run(work, "rev-parse", "HEAD").trim();
        run(work, "push", "-q", "-u", "origin", "cs/ahead");

        // Branch whose wrong remote (`fork`) will be pushed ahead (must NOT cancel).
        run(work, "checkout", "-q", "-b", "cs/wrong-remote", oldHead);
        run(work, "push", "-q", "-u", "origin", "cs/wrong-remote");
        run(work, "commit", "-q", "--allow-empty", "-m", "fork-only");
        run(work, "push", "-q", "fork", "cs/wrong-remote");

        run(work, "checkout", "-q", "cs/work");
        const otherParentId = ThreadId.make("thread:mcp-pushed-past-other-parent");
        const review = (
          id: string,
          parent: ThreadId,
          branch: string,
          baselineTip: string | null,
        ) => ({
          parentThreadId: parent,
          taskId: NodeId.make(`node:${id}`),
          childThreadId: ThreadId.make(`thread:${id}`),
          head: oldHead,
          pushWatch: {
            worktree: work,
            branch,
            trackingRef: `refs/remotes/origin/${branch}`,
            baselineTip,
          },
        });
        const stale = review("mcp-pushed-past", parentThreadId, "cs/work", oldHead);
        const alreadyAhead = review(
          "mcp-pushed-past-already-ahead",
          otherParentId,
          "cs/ahead",
          alreadyAheadTip,
        );
        const wrongRemote = review(
          "mcp-pushed-past-wrong-remote",
          otherParentId,
          "cs/wrong-remote",
          oldHead,
        );
        const unpushed = review("mcp-pushed-past-elsewhere", otherParentId, "cs/other", null);
        const stops: Array<{ readonly taskId: NodeId; readonly reason: string | undefined }> = [];
        const stopped = yield* Deferred.make<void>();
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            listActiveReviewTasks: () =>
              Effect.succeed([stale, alreadyAhead, wrongRemote, unpushed]),
            // Uses persisted pushWatch directly without reading mutable parent thread state.
            cancelDelegatedTask: ({ taskId, command }) =>
              Effect.sync(() => void stops.push({ taskId, reason: command.reason })).pipe(
                Effect.andThen(Deferred.succeed(stopped, undefined)),
              ),
            stopDelegatedTasks: () => Effect.void,
            getThreadRecords: () =>
              Effect.succeed({ runs: [] } as unknown as OrchestrationV2ThreadProjection),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([]),
          adapterRegistryLayer([]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const layer = layerOrchestratorServiceWithGit({
          execute: ({ cwd, args }) =>
            Effect.sync(() => {
              const res = NodeChildProcess.spawnSync(
                "git",
                ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args],
                { cwd, encoding: "utf8" },
              );
              return { exitCode: res.status ?? 1, stdout: res.stdout ?? "", stderr: "" } as never;
            }),
        }).pipe(Layer.provide(dependencies));

        yield* Effect.gen(function* () {
          yield* OrchestratorMcpService.OrchestratorMcpService;
          // Made and pushed from a shell: no server call, no newer review, no client watching.
          run(work, "commit", "-q", "--allow-empty", "-m", "second");
          run(work, "push", "-q", "origin", "cs/work");
          yield* TestClock.adjust(PUSH_POLL_INTERVAL);
          yield* Deferred.await(stopped);
        }).pipe(Effect.provide(layer));

        const newHead = run(work, "rev-parse", "HEAD").trim();
        assert.deepStrictEqual(stops, [
          {
            taskId: stale.taskId,
            reason: `Superseded: HEAD moved from ${oldHead.slice(0, 12)} to ${newHead.slice(0, 12)} when origin/cs/work was pushed, so this review no longer answers for the branch.`,
          },
        ]);
      }),
  );

  it.effect(
    "review start persists normalized checkout and pushWatch on own feature branch, skips default branches, and leaves foreign target.projectId unset",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcp-review-watch-capture-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
        );
        const run = (cwd: string, ...args: ReadonlyArray<string>) =>
          NodeChildProcess.execFileSync(
            "git",
            ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args],
            { cwd, encoding: "utf8" },
          ).trim();
        const setupRepo = (name: string, branch: string) => {
          const remote = NodePath.join(root, `${name}.git`);
          const dir = NodePath.join(root, name);
          run(root, "init", "-q", "--bare", "-b", "main", remote);
          run(root, "init", "-q", "-b", "main", dir);
          run(dir, "commit", "-q", "--allow-empty", "-m", "base");
          run(dir, "remote", "add", "origin", remote);
          run(dir, "push", "-q", "-u", "origin", "main");
          run(dir, "remote", "set-head", "origin", "-a");
          if (branch !== "main") {
            run(dir, "checkout", "-q", "-b", branch);
            run(dir, "commit", "-q", "--allow-empty", "-m", "work");
            run(dir, "push", "-q", "-u", "origin", branch);
          }
          return { dir, head: run(dir, "rev-parse", "HEAD") };
        };
        const mainRepo = setupRepo("main-repo", "main");
        const featureRepo = setupRepo("feature-repo", "cs/feature");
        const foreignRepo = setupRepo("foreign-repo", "cs/foreign");
        const foreignProjectId = ProjectId.make("project:foreign-review");
        const commands: Array<OrchestrationV2ServerCommand> = [];
        let createdSubagents: Array<Record<string, unknown>> = [];
        let activeParentRepo = mainRepo;
        let activeParentBranch = "main";
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? {
                      ...parentProjection(createdSubagents),
                      thread: {
                        ...parentProjection(createdSubagents).thread,
                        worktreePath: activeParentRepo.dir,
                        branch: activeParentBranch,
                      },
                    }
                  : childProjection,
              ),
            getThreadShell: (threadId) =>
              Effect.succeed({
                ...liveThreadShell(threadId),
                worktreePath: activeParentRepo.dir,
                branch: activeParentBranch,
              }),
            listAppOwnedChildThreadIds: () => Effect.succeed([]),
            delegatedTaskResultPending: () => Effect.succeed(false),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                const subagentId = NodeId.make(`node:mcp-review-watch-${commands.length}`);
                const subagent = {
                  id: subagentId,
                  threadId: parentThreadId,
                  origin: "app_owned",
                  childThreadId,
                  providerInstanceId: codexInstanceId,
                  model: "gpt-5.4",
                  status: "running",
                  result: null,
                  completionDelivery: { state: "pending" },
                  ...(command.type === "delegated_task.request" && command.review
                    ? { review: { part: 1, round: 1, ...command.review } }
                    : {}),
                };
                if (command.type === "delegated_task.request") {
                  createdSubagents = [...createdSubagents, subagent];
                }
                return {
                  sequence: 1,
                  storedEvents:
                    command.type === "delegated_task.request"
                      ? [{ event: { type: "subagent.updated", payload: subagent } }]
                      : [],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({
            getById: (id) =>
              Effect.succeedSome({
                id,
                title: id === foreignProjectId ? "Foreign" : "Main",
                workspaceRoot: id === foreignProjectId ? foreignRepo.dir : activeParentRepo.dir,
              } as never),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const layer = layerOrchestratorServiceWithGit({
          execute: ({ cwd, args }) =>
            Effect.sync(() => {
              const res = NodeChildProcess.spawnSync(
                "git",
                ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args],
                { cwd, encoding: "utf8" },
              );
              let stdout = res.stdout ?? "";
              // Simulate unnormalized --show-toplevel output (e.g., redundant `.` segment or forward slashes on Windows).
              if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
                const lines = stdout.split(/\r?\n/);
                if (lines[0]) lines[0] = `${lines[0]}/.`;
                stdout = lines.join("\n");
              }
              return { exitCode: res.status ?? 1, stdout, stderr: "" } as never;
            }),
          resolveCommit: ({ cwd, revision }) =>
            Effect.succeed({ commitSha: run(cwd, "rev-parse", revision) }),
          resolvePrimaryRemoteName: () => Effect.succeed("origin"),
          resolveDefaultBranchName: () => Effect.succeed("main"),
        }).pipe(Layer.provide(dependencies));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          // 1. Parent on default branch `main`: normalized worktree & head recorded, NO pushWatch.
          yield* service.delegateTask(scope, {
            task: "Review main.",
            role: "review",
            mode: "async",
            clientRequestId: "review-default-branch",
          });
          // 2. Parent on feature branch `cs/feature`: normalized worktree, head & pushWatch recorded.
          activeParentRepo = featureRepo;
          activeParentBranch = "cs/feature";
          yield* service.delegateTask(scope, {
            task: "Review own feature branch.",
            role: "review",
            mode: "async",
            isolation: "worktree",
            clientRequestId: "review-own-feature-branch",
          });
          // 3. Foreign target.projectId whose workspaceRoot happens to have `cs/foreign` checked out:
          // must NOT bind head, worktree, or pushWatch to the unowned foreign workspaceRoot.
          yield* service.delegateTask(scope, {
            task: "Review foreign.",
            role: "review",
            mode: "async",
            isolation: "worktree",
            target: { projectId: foreignProjectId },
            clientRequestId: "review-foreign-project",
          });
        }).pipe(Effect.provide(layer));

        const requests = commands.filter(
          (
            command,
          ): command is Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }> =>
            command.type === "delegated_task.request",
        );
        assert.equal(requests.length, 3);
        assert.deepStrictEqual(requests[0]!.review, {
          head: mainRepo.head,
          worktree: NodePath.normalize(mainRepo.dir),
        });
        assert.deepStrictEqual(requests[1]!.review, {
          head: featureRepo.head,
          worktree: NodePath.normalize(featureRepo.dir),
          pushWatch: {
            worktree: NodePath.normalize(featureRepo.dir),
            branch: "cs/feature",
            trackingRef: "refs/remotes/origin/cs/feature",
            baselineTip: featureRepo.head,
          },
        });
        assert.isUndefined(requests[2]!.review?.head);
        assert.isUndefined(requests[2]!.review?.worktree);
        assert.isUndefined(requests[2]!.review?.pushWatch);
      }),
  );

  it.effect(
    "a review of a newer descendant HEAD stops the same part's review on an older ancestor, but a reset to an older commit does not",
    () =>
      Effect.gen(function* () {
        const oldHead = "a".repeat(40);
        const newHead = "b".repeat(40);
        const staleId = NodeId.make("node:mcp-superseded-review");
        const staleChildId = ThreadId.make("thread:mcp-superseded-review-child");
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const reviewTask = (id: NodeId, child: ThreadId, head: string) => ({
          id,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId: child,
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
          status: "running",
          result: null,
          completionDelivery: { state: "pending" },
          review: { part: 1, round: 1, head, worktree: "/work" },
        });
        const stale = reviewTask(staleId, staleChildId, oldHead);
        const fresh = reviewTask(taskId, childThreadId, newHead);
        const reverseId = NodeId.make("node:mcp-reverse-review");
        const reverseChildId = ThreadId.make("thread:mcp-reverse-review-child");
        const reverse = reviewTask(reverseId, reverseChildId, oldHead);
        let currentHead = newHead;
        let dispatchedSubagents: Array<Record<string, unknown>> = [stale];
        const staleChild = {
          ...childProjection,
          thread: { id: staleChildId, title: "Old review" },
          runs: [{ id: RunId.make("run:mcp-superseded-review"), ordinal: 1, status: "running" }],
        } as unknown as OrchestrationV2ThreadProjection;
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(dispatchedSubagents)
                  : threadId === staleChildId
                    ? staleChild
                    : childProjection,
              ),
            getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
            listAppOwnedChildThreadIds: () => Effect.succeed([]),
            delegatedTaskResultPending: () => Effect.succeed(false),
            stopDelegatedTasks: () => Effect.void,
            cancelDelegatedTask: ({ command }) => Effect.sync(() => void commands.push(command)),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                const created = currentHead === newHead ? fresh : reverse;
                if (command.type === "delegated_task.request") {
                  dispatchedSubagents = [...dispatchedSubagents, created];
                }
                return {
                  sequence: 1,
                  storedEvents:
                    command.type === "delegated_task.request"
                      ? [{ event: { type: "subagent.updated", payload: created } }]
                      : [],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeedSome({ id: projectId, workspaceRoot: "/work" } as never),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const layer = layerOrchestratorServiceWithGit({
          execute: ({ args }) => {
            const joined = args.join(" ");
            if (joined === "rev-parse HEAD") {
              return Effect.succeed({
                exitCode: 0,
                stdout: `${currentHead}\n`,
                stderr: "",
              } as never);
            }
            if (joined === `merge-base --is-ancestor ${oldHead} ${newHead}`) {
              return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" } as never);
            }
            if (joined === `merge-base --is-ancestor ${newHead} ${oldHead}`) {
              return Effect.succeed({ exitCode: 1, stdout: "", stderr: "" } as never);
            }
            return Effect.succeed({ exitCode: 1, stdout: "", stderr: "" } as never);
          },
        }).pipe(Layer.provide(dependencies));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          // Forward review on descendant newHead cancels stale review on oldHead.
          yield* service.delegateTask(scope, {
            task: "Review the diff.",
            role: "review",
            mode: "async",
            clientRequestId: "review-new-head",
          });
          // Mark stale cancelled, keep fresh running, then reset checkout back to oldHead.
          dispatchedSubagents = [fresh];
          currentHead = oldHead;
          yield* service.delegateTask(scope, {
            task: "Review older reset commit.",
            role: "review",
            mode: "async",
            clientRequestId: "review-old-head",
          });
        }).pipe(Effect.provide(layer));

        const stops = commands.flatMap((command) =>
          command.type === "thread.stop"
            ? [{ threadId: command.threadId, reason: command.reason }]
            : [],
        );
        assert.deepStrictEqual(stops, [
          {
            threadId: staleChildId,
            reason: `Stopped by an agent: Superseded: HEAD moved from ${oldHead.slice(0, 12)} to ${newHead.slice(0, 12)}, and task ${taskId} runs this review on the new HEAD.`,
          },
        ]);
      }),
  );

  describe("resolveRuntimeMode", () => {
    const muse = {
      modelSelection: { instanceId: ProviderInstanceId.make("muse"), model: "muse-model" },
      supportedRuntimeModes: ["approval-required", "full-access"] as const,
    };

    it.effect("refuses an explicit mode the target provider does not offer", () =>
      Effect.gen(function* () {
        const error = yield* resolveRuntimeMode("full-access", "auto-accept-edits", muse).pipe(
          Effect.flip,
        );
        assert.equal(error.code, "invalid_request");
        assert.include(error.message, "approval-required, full-access");
      }),
    );

    it.effect("steps an inherited mode down to the broadest one the provider offers", () =>
      Effect.gen(function* () {
        assert.equal(yield* resolveRuntimeMode("full-access", "inherit", muse), "full-access");
        assert.equal(yield* resolveRuntimeMode("auto", undefined, muse), "approval-required");
      }),
    );
  });

  it.effect("an unadvertised model refusal names advertised slugs to retry with", () =>
    Effect.gen(function* () {
      const codex = providerSnapshot({
        instanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
      });
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          {
            ...codex,
            models: [
              { slug: "claude-opus-4-1", isLegacy: true },
              ...Array.from({ length: 9 }, (_, index) => ({ slug: `claude-opus-5-${index + 1}` })),
            ].map((model) => ({ ...model, name: model.slug, isCustom: false, capabilities: null })),
            version: "2.1.302",
            updateRequiredModels: [
              { slug: "claude-fable-5-2", name: "Claude Fable 5.2", minVersion: "2.1.321" },
            ],
          },
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const refuse = (model: string) =>
          service
            .delegateTask(scope, {
              task: "Summarize the diff.",
              target: { providerInstanceId: codexInstanceId, model },
              mode: "async",
              clientRequestId: `delegate-unadvertised-${model}`,
            })
            .pipe(Effect.flip);

        const prefixed = yield* refuse("anthropic/claude-opus-5-3");
        assert.equal(prefixed.code, "model_unavailable");
        assert.equal(
          prefixed.message,
          "Model anthropic/claude-opus-5-3 is not advertised by provider codex. " +
            "Did you mean claude-opus-5-3?",
        );

        const unmatched = yield* refuse("opus-5.5");
        assert.equal(
          unmatched.message,
          "Model opus-5.5 is not advertised by provider codex. Advertised models: " +
            "claude-opus-5-1, claude-opus-5-2, claude-opus-5-3, claude-opus-5-4, claude-opus-5-5, " +
            "claude-opus-5-6, claude-opus-5-7, claude-opus-5-8 and 2 more; " +
            "orchestrator_capabilities with search finds them.",
        );

        const updateRequired = yield* refuse("claude-fable-5-2");
        assert.equal(updateRequired.code, "model_unavailable");
        assert.include(updateRequired.message, "v2.1.302");
        assert.include(updateRequired.message, "2.1.321");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect.each([
    { failingType: "thread.create", prefix: "Unable to create thread 1: " },
    { failingType: "message.dispatch", prefix: "Unable to start thread 1: " },
    {
      failingType: "thread.created.record",
      prefix: "Unable to record thread 1 in the parent timeline: ",
    },
  ] as const)(
    "reports the dispatch cause instead of the generic wrapper when create_threads' $failingType dispatch fails",
    ({ failingType, prefix }) =>
      Effect.gen(function* () {
        const childThreadId = ThreadId.make("thread:mcp-providers-create-child");
        const childShell = {
          thread: {
            id: childThreadId,
            title: "Child",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
          },
          runs: [],
        } as unknown as OrchestrationV2ThreadProjection;
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadRecords: (threadId) =>
              Effect.succeed(threadId === parentThreadId ? parentProjection([]) : childShell),
            dispatch: (command) =>
              command.type === failingType
                ? Effect.fail(
                    new OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause: new Error("refused by the orchestrator"),
                    }) as never,
                  )
                : Effect.succeed({ storedEvents: [] } as never),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const error = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service
            .createThreads(scope, {
              threads: [{ prompt: "Summarize the diff." }],
              clientRequestId: `create-threads-dispatch-cause-${failingType}`,
            })
            .pipe(Effect.flip);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
        assert.equal(error.code, "orchestration_error");
        assert.equal(error.message, `${prefix}refused by the orchestrator`);
      }),
  );

  it.effect("reports the dispatch cause instead of the generic wrapper when delegating fails", () =>
    Effect.gen(function* () {
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
          dispatch: (command) =>
            Effect.fail(
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: new Error("refused by the orchestrator"),
              }) as never,
            ),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const error = yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            mode: "async",
            clientRequestId: "delegate-dispatch-cause",
          })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      assert.equal(error.code, "orchestration_error");
      assert.equal(error.message, "Unable to create delegated task: refused by the orchestrator");
    }),
  );

  it.effect.each([
    { name: "ten-minute default", timeoutMs: undefined, budgetMs: 600_000 },
    { name: "one-hour maximum", timeoutMs: 3_600_000, budgetMs: 3_600_000 },
  ])("keeps a secret request pending for its $name", (scenario) =>
    Effect.gen(function* () {
      const pending = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<void>();
      const statuses = yield* Ref.make<ReadonlyArray<string>>([]);
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: () => Effect.succeed({ ...parentProjection([]), turnItems: [] }),
          dispatch: (command) => {
            if (command.type !== "secret_request.record") return Effect.die("Unexpected command");
            return Ref.update(statuses, (values) => [...values, command.secretStatus]).pipe(
              Effect.andThen(Deferred.succeed(pending, undefined)),
              Effect.as({} as never),
            );
          },
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([]),
        adapterRegistryLayer([]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .requestSecret(scope, {
            label: "Token",
            reason: "Connect the account.",
            ...(scenario.timeoutMs === undefined ? {} : { timeoutMs: scenario.timeoutMs }),
          })
          .pipe(
            Effect.tap(() => Deferred.succeed(returned, undefined)),
            Effect.forkChild,
          );
        yield* Deferred.await(pending);
        yield* TestClock.adjust(Duration.millis(scenario.budgetMs - 1));
        assert.isFalse(yield* Deferred.isDone(returned));
        assert.deepEqual(yield* Ref.get(statuses), ["pending"]);
        yield* TestClock.adjust(Duration.millis(1));
        assert.include(yield* Fiber.join(waiting), { status: "timed_out" });
        assert.deepEqual(yield* Ref.get(statuses), ["pending", "cancelled"]);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect.each([
    { name: "default", timeoutMs: undefined, budgetMs: 30_000 },
    { name: "capped", timeoutMs: 3_600_000, budgetMs: 45_000 },
    { name: "shorter requested", timeoutMs: 500, budgetMs: 500 },
  ])("returns task and thread handles at the $name wait budget", (scenario) =>
    Effect.gen(function* () {
      const subscribed = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<void>();
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const threadWaitBudgets = yield* Ref.make<ReadonlyArray<number | undefined>>([]);
      const task = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        providerInstanceId: codexInstanceId,
        driver: "codex",
        childThreadId,
        model: "gpt-5.4",
        status: "running",
        result: null,
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId ? parentProjection([task]) : childProjection,
            ),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () =>
            Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.never),
            ),
          waitForThread: (input) =>
            Ref.update(threadWaitBudgets, (budgets) => [...budgets, input.timeoutMs]).pipe(
              Effect.as({ threadId: parentThreadId, run: null, timedOut: true }),
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.as({
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
              } as never),
            ),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const budget = scenario.timeoutMs === undefined ? {} : { timeoutMs: scenario.timeoutMs };
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait", ...budget })
          .pipe(
            Effect.tap(() => Deferred.succeed(returned, undefined)),
            Effect.forkChild,
          );
        yield* Deferred.await(subscribed);
        yield* TestClock.adjust(Duration.millis(scenario.budgetMs - 1));
        assert.isFalse(yield* Deferred.isDone(returned));
        yield* TestClock.adjust(Duration.millis(1));
        const result = yield* Fiber.join(waiting);
        assert.include(result, { taskId, childThreadId, status: "running", waitTimedOut: true });
        assert.include((yield* Ref.get(dispatched)).at(-1), {
          type: "delegated_task.wake-policy",
          completionWake: "always",
        });

        yield* service.waitForThread(scope, { threadId: parentThreadId, ...budget });
        assert.deepEqual(yield* Ref.get(threadWaitBudgets), [scenario.budgetMs]);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );
});

describe("OrchestratorMcpService thread lookup", () => {
  const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
  const launched = liveThreadShell(ThreadId.make(`mcp:${bareId}`));
  const deletedLaunched = { ...launched, deletedAt: DateTime.makeUnsafe("2026-10-05T00:00:00Z") };
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:thread-lookup"),
    requestNamespace: "client:thread-lookup",
    thread: undefined,
    client: { sessionId: "thread-lookup", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
    linkedEnvironments: false,
  };
  const service = (
    shells: ReadonlyArray<OrchestrationV2ThreadShell>,
    sent: Ref.Ref<number>,
    overrides: Partial<ThreadManagementService.ThreadManagementService["Service"]> = {},
  ) =>
    layerOrchestratorService.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            getThreadShell: (threadId) =>
              Effect.succeed(shells.find((shell) => shell.id === threadId) ?? null),
            sendToThread: () => Ref.update(sent, (count) => count + 1).pipe(Effect.as({} as never)),
            hasReceipt: () => Effect.succeed(false),
            ...overrides,
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ),
      ),
    );
  const failuresFor = (shells: ReadonlyArray<OrchestrationV2ThreadShell>) =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      return yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const read = yield* mcp.readThread(client, { threadId: bareId }).pipe(Effect.flip);
        const send = yield* mcp
          .sendToThread(client, { threadId: bareId, message: "hello" })
          .pipe(Effect.flip);
        const wait = yield* mcp.waitForThread(client, { threadId: bareId }).pipe(Effect.flip);
        return { read, send, wait, sends: yield* Ref.get(sent) };
      }).pipe(Effect.provide(service(shells, sent)));
    });

  it.effect("points a bare uuid at the mcp: thread it belongs to", () =>
    Effect.gen(function* () {
      const { read, send, wait, sends } = yield* failuresFor([launched]);
      for (const error of [read, send, wait]) {
        assert.equal(error.code, "thread_not_found");
        assert.include(error.message, `mcp:${bareId}`);
      }
      assert.equal(sends, 0);
    }),
  );

  it.effect("points a pasted thread link at the thread it names", () =>
    Effect.gen(function* () {
      const delegated = liveThreadShell(ThreadId.make("thread:delegated-task:command%3Amcp%3Aabc"));
      const ref = { environmentId: client.environmentId, threadId: delegated.id };
      const sent = yield* Ref.make(0);
      yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        for (const link of [
          `t3-thread://v2/${ref.environmentId}/${ref.threadId}`,
          formatThreadLink(ref, "Delegated task"),
          hostedThreadLink(ref),
        ]) {
          const read = yield* mcp
            .readThread(client, { threadId: ThreadId.make(link) })
            .pipe(Effect.flip);
          assert.equal(read.code, "thread_not_found");
          assert.include(read.message, `\`${delegated.id}\``);
          assert.include(read.message, "is a thread link");
          assert.notInclude(read.message, "no longer available");
        }
      }).pipe(Effect.provide(service([delegated], sent)));
    }),
  );

  it.effect("refuses a send Auto has no route for as auto_mode_unavailable", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      const error = yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* mcp
          .sendToThread(client, { threadId: launched.id, message: "hello" })
          .pipe(Effect.flip);
      }).pipe(
        Effect.provide(
          service([launched], sent, {
            getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(launched)),
            sendToThread: (command) =>
              Effect.fail(
                new Orchestrator.OrchestratorAutoRouteUnavailableError({
                  commandId: command.commandId,
                  detail: "No eligible route.",
                }),
              ),
          }),
        ),
      );
      assert.deepEqual(
        [error.code, error.message],
        ["auto_mode_unavailable", "No eligible route."],
      );
    }),
  );

  it.effect("refuses a send whose clientRequestId already carried another message", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      const resend = (message: string) =>
        Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* mcp
            .sendToThread(client, { threadId: launched.id, message, clientRequestId: "same-key" })
            .pipe(Effect.flip);
        }).pipe(
          Effect.provide(
            service([launched], sent, {
              getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(launched)),
              hasReceipt: () => Effect.succeed(true),
              getMessagesById: () =>
                Effect.succeed({ get: () => ({ text: "first message" }) } as never),
            }),
          ),
        );
      const refused = yield* resend("another message");
      assert.equal(refused.code, "invalid_request");
      assert.include(refused.message, "clientRequestId-reused");
      assert.equal(yield* Ref.get(sent), 0);
    }),
  );

  it.effect("keeps the plain message for an id that matches nothing", () =>
    Effect.gen(function* () {
      const { read, send, wait } = yield* failuresFor([]);
      assert.equal(read.code, "thread_not_found");
      assert.equal(read.message, `Thread ${bareId} was not found.`);
      assert.equal(send.code, "thread_not_found");
      assert.equal(send.message, `Thread ${bareId} was not found.`);
      assert.equal(wait.code, "thread_not_found");
      assert.equal(wait.message, send.message);
    }),
  );

  it.effect("does not name an mcp: thread that was deleted", () =>
    Effect.gen(function* () {
      const { read, send, wait } = yield* failuresFor([deletedLaunched]);
      assert.equal(read.message, `Thread ${bareId} was not found.`);
      assert.equal(send.message, `Thread ${bareId} was not found.`);
      assert.equal(wait.message, send.message);
    }),
  );

  it.effect("tells an agent steering a finished thread to start a new turn instead", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      return yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        for (const mode of ["steer", "restart"] as const) {
          const error = yield* mcp
            .sendToThread(client, { threadId: launched.id, message: "hello", mode })
            .pipe(Effect.flip);
          assert.equal(error.code, "thread_not_sendable");
          assert.include(error.message, 'mode: "auto"');
          assert.include(error.message, '"queue"');
        }
      }).pipe(
        Effect.provide(
          service([launched], sent, {
            getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(launched)),
            sendToThread: (input) =>
              Effect.fail(
                new ThreadManagementService.ThreadManagementNoSteerableRunError({
                  threadId: input.threadId,
                  mode: input.mode === "restart" ? "restart" : "steer",
                }),
              ),
          }),
        ),
      );
    }),
  );

  it.effect("records the linked environment's thread that sent a message", () =>
    Effect.gen(function* () {
      const target = liveThreadShell(ThreadId.make("thread:target"));
      const sender = {
        environmentId: EnvironmentId.make("environment:a"),
        threadId: ThreadId.make("thread:orc"),
        title: "orc lead",
      };
      const linked = (senderThread?: typeof sender): McpInvocationScope => ({
        ...client,
        client: {
          sessionId: "link-a",
          label: "A",
          access: "full-access",
          linked: true,
          ...(senderThread === undefined ? {} : { senderThread }),
        },
      });
      const sendAs = (scope: McpInvocationScope) =>
        Effect.gen(function* () {
          const inputs: Array<ThreadManagementService.ThreadManagementSendInput> = [];
          const sent = yield* Ref.make(0);
          yield* Effect.gen(function* () {
            const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
            yield* mcp.sendToThread(scope, { threadId: target.id, message: "hello" });
          }).pipe(
            Effect.provide(
              service([target], sent, {
                getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(target)),
                sendToThread: (input) => {
                  inputs.push(input);
                  return Effect.succeed({
                    run: { id: RunId.make("run:sent"), status: "running" },
                    delivery: "started",
                  } as never);
                },
              }),
            ),
          );
          return inputs[0];
        });

      const fromLink = yield* sendAs(linked(sender));
      assert.deepStrictEqual(fromLink?.linkedSender, sender);
      assert.isUndefined(fromLink?.senderThreadId);
      assert.isUndefined((yield* sendAs(linked()))?.linkedSender);
    }),
  );

  it.effect("refuses waiting without orchestration capability before reading the target", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      return yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* mcp
          .waitForThread({ ...client, capabilities: new Set() }, { threadId: bareId })
          .pipe(Effect.flip);
        assert.equal(error.code, "capability_denied");
      }).pipe(
        Effect.provide(
          service([], sent, {
            getThreadShell: () => Effect.die("Unauthorized target access"),
          }),
        ),
      );
    }),
  );

  it.effect("waits on the caller's own thread without a separate shell lookup", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      return yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* mcp.waitForThread(
          {
            ...client,
            thread: {
              threadId: launched.id,
              providerSessionId: "provider-session:wait-self",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
          },
          { threadId: launched.id },
        );
        assert.deepEqual(result, {
          threadId: launched.id,
          runId: null,
          status: "idle",
          timedOut: false,
        });
      }).pipe(
        Effect.provide(
          service([], sent, {
            getThreadShell: () => Effect.die("Unexpected shell lookup for the caller"),
            getThreadRecords: () => Effect.succeed(idleThreadProjection(launched)),
            waitForThread: () =>
              Effect.succeed({ threadId: launched.id, run: null, timedOut: false }),
          }),
        ),
      );
    }),
  );

  it.effect("starts a demand of its own for work a client outside any thread sends", () =>
    Effect.gen(function* () {
      const sent = yield* Ref.make(0);
      const inputs: Array<ThreadManagementService.ThreadManagementSendInput> = [];
      const forwardedDemand = originalDemandId("message", "thread:laptop", "message:laptop");
      const send = (scope: McpInvocationScope, clientRequestId: string) =>
        Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* mcp.sendToThread(scope, {
            threadId: launched.id,
            message: "hello",
            clientRequestId,
          });
        }).pipe(
          Effect.provide(
            service([launched], sent, {
              getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(launched)),
              sendToThread: (input) =>
                Effect.sync(() => {
                  inputs.push(input);
                  return {
                    run: { id: RunId.make("run:client-send"), status: "running" },
                    delivery: "started",
                  } as never;
                }),
            }),
          ),
        );
      const own = yield* send(client, "send-own");
      yield* send(
        { ...client, client: { ...client.client!, linked: true, demandId: forwardedDemand } },
        "send-linked",
      );
      assert.deepEqual(
        inputs.map((input) => input.demandId),
        [originalDemandId("thread-send", launched.id, own.messageId), forwardedDemand],
      );
      for (const action of ["resume", "silent", "unshipped"]) {
        yield* send(client, `chat-doctor-run-1-${action}-${"a".repeat(64)}`);
      }
      assert.deepEqual(
        inputs.map((input) => input.agentRecovery === true),
        [false, false, true, true, false],
      );
    }),
  );
});

describe("OrchestratorMcpService thread list", () => {
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:thread-list"),
    requestNamespace: "client:thread-list",
    thread: undefined,
    client: { sessionId: "thread-list", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };
  const shell = (
    id: string,
    projectId: string,
    snoozed: boolean,
    waiting = false,
    pinned = false,
  ) => ({
    ...liveThreadShell(ThreadId.make(id)),
    projectId: ProjectId.make(projectId),
    status: "completed" as const,
    snoozedUntil: snoozed ? DateTime.makeUnsafe("2099-01-01T00:00:00Z") : null,
    pinnedAt: pinned ? DateTime.makeUnsafe("2026-01-01T00:00:00Z") : null,
    blockedOnThreadWait: waiting,
    pendingBackgroundTasks: waiting
      ? [
          {
            taskId: "task-subagent",
            kind: "subagent" as const,
            description: "Review the diff",
            parentTaskId: "task-parent",
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: ThreadId.make("thread:b-child"),
          },
          { taskId: "task-tests", kind: "command" as const, awaited: true as const },
        ]
      : [],
  });
  const launcher = { threadId: ThreadId.make("thread:a-launcher") };
  const shells = [
    { ...shell("thread:a-snoozed", "project:a", true), launchedFrom: launcher },
    shell("thread:a-awake", "project:a", false),
    shell("thread:b-snoozed", "project:b", true, true, true),
    {
      ...shell("thread:a-awaiting-command", "project:a", false),
      activityRunStatus: null,
      pendingBackgroundTasks: [
        { taskId: "sleep-600", kind: "command" as const, awaited: true as const },
      ],
    },
    {
      ...shell("thread:c-settled", "project:c", false),
      settledOverride: "settled" as const,
      settledAt: DateTime.makeUnsafe("2026-01-02T00:00:00Z"),
    },
    {
      ...shell("thread:c-awaiting-command", "project:c", false),
      activityRunStatus: null,
      pendingBackgroundTasks: [
        { taskId: "sleep-600", kind: "command" as const, awaited: true as const },
      ],
    },
  ];
  const shellRequests: Array<ReadonlyArray<ThreadId>> = [];
  const service = layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          listProjectThreads: (input) =>
            Effect.succeed(
              shells.filter(
                (thread) => input.projectId === undefined || thread.projectId === input.projectId,
              ),
            ),
          listActiveShellIndex: () =>
            Effect.succeed(
              shells.map((thread) => ({
                ...thread,
                mayBeLive: isLiveSubagentShell(thread),
                hasRemoteTasks: false,
                localParentThreadId: null,
              })),
            ),
          getShellSnapshot: (options) => {
            const threadIds = options?.threadIds ?? shells.map((thread) => thread.id);
            shellRequests.push(threadIds);
            return Effect.succeed({
              threads: shells.filter((thread) => threadIds.includes(thread.id)),
            } as never);
          },
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            shells.some((thread) => thread.projectId === id)
              ? Effect.succeedSome({
                  id,
                  title: id,
                  workspaceRoot: `/projects/${id}`,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-10-18T00:00:00.000Z",
                  updatedAt: "2026-10-18T00:00:00.000Z",
                  deletedAt: null,
                })
              : Effect.succeedNone,
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      ),
    ),
  );

  it.effect("lists a compact row by default and every field with fields: full", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const compact = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
      });
      const full = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
        fields: "full",
      });
      assert.deepStrictEqual(Object.keys(compact.threads[0] ?? {}).toSorted(), [
        "launchedFrom",
        "link",
        "model",
        "parentThreadId",
        "status",
        "threadId",
        "title",
        "updatedAt",
      ]);
      assert.equal(full.threads[0]?.settled, false);
      assert.deepEqual(compact.threads[0]?.launchedFrom, launcher);
    }).pipe(Effect.provide(service)),
  );

  it.effect("lists snoozed threads across every project with allProjects", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, {
        allProjects: true,
        projectId: ProjectId.make("project:a"),
        snoozed: true,
      });
      assert.equal(listed.projectId, null);
      assert.deepStrictEqual(
        listed.threads.map((thread) => [String(thread.threadId), String(thread.projectId)]),
        [
          ["thread:a-snoozed", "project:a"],
          ["thread:b-snoozed", "project:b"],
        ],
      );
      const full = yield* mcp.listThreads(client, {
        allProjects: true,
        snoozed: true,
        fields: "full",
      });
      assert.deepStrictEqual(
        full.threads.map((thread) => thread.pinned),
        [false, true],
      );
      assert.deepStrictEqual(
        full.threads.map((thread) => [thread.blockedOnThreadWait, thread.pendingBackgroundTasks]),
        [
          [false, []],
          [
            true,
            [
              {
                taskId: "task-subagent",
                kind: "subagent",
                description: "Review the diff",
                childThreadId: ThreadId.make("thread:b-child"),
              },
              { taskId: "task-tests", kind: "command", awaited: true },
            ],
          ],
        ],
      );
    }).pipe(Effect.provide(service)),
  );

  it.effect("refuses a projectId that names no project", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp
        .listThreads(client, { projectId: ProjectId.make("project:missing") })
        .pipe(Effect.result);
      if (Result.isSuccess(listed)) {
        assert.fail(`listed threads for a missing project: ${JSON.stringify(listed.success)}`);
      }
      assert.equal(listed.failure.code, "invalid_request");
      assert.include(listed.failure.message, "not found");
    }).pipe(Effect.provide(service)),
  );

  it.effect("counts a thread holding awaited background work as live in the status filter", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
        statuses: ["preparing", "queued", "starting", "running", "waiting"],
      });
      assert.deepStrictEqual(
        listed.threads.map((thread) => thread.threadId),
        ["thread:a-awaiting-command"],
      );
    }).pipe(Effect.provide(service)),
  );

  it.effect("skips building shells for settled threads when every status filter is live", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      shellRequests.length = 0;
      const listed = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:c"),
        statuses: ["preparing", "queued", "starting", "running", "waiting"],
      });
      assert.deepStrictEqual(
        listed.threads.map((thread) => thread.threadId),
        ["thread:c-awaiting-command"],
      );
      assert.notInclude(shellRequests.flat(), ThreadId.make("thread:c-settled"));
    }).pipe(Effect.provide(service)),
  );

  it.effect("builds shells only for the threads on the page", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      shellRequests.length = 0;
      const listed = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
        limit: 1,
      });
      assert.deepStrictEqual(
        [listed.threads.map((thread) => thread.threadId), listed.total, listed.nextCursor],
        [["thread:a-snoozed"], 3, 1],
      );
      assert.deepStrictEqual(shellRequests, [[ThreadId.make("thread:a-snoozed")]]);
    }).pipe(Effect.provide(service)),
  );

  it.effect("points a caller outside any thread at allProjects when it omits projectId", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const error = yield* mcp.listThreads(client, {}).pipe(Effect.flip);
      assert.equal(error.code, "target_required");
      assert.include(error.message, "allProjects");
    }).pipe(Effect.provide(service)),
  );
});

describe("OrchestratorMcpService thread stop", () => {
  const driver = ProviderDriverKind.make("codex");
  const instanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId, model: "gpt-5.4" };
  const threadId = ThreadId.make("thread:mcp-stop");
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-stop"),
    requestNamespace: "client:mcp-stop",
    thread: undefined,
    client: { sessionId: "mcp-stop", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  // A provider whose turns run until they are interrupted.
  const liveAdapter = (cwd: string): ProviderAdapter.ProviderAdapterV2["Service"] => ({
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId: appThreadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${appThreadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${appThreadId}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: null,
                ordinal: turn.providerTurnOrdinal,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            }).pipe(Effect.asVoid),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  });

  it.effect.each([
    {
      name: "a running turn",
      queued: false,
      stop: { reason: undefined, message: "Stopped by an agent" },
    },
    {
      name: "a running turn with a queued message",
      queued: true,
      stop: { reason: "Make room", message: "Stopped by an agent: Make room" },
    },
  ])("t3_thread_interrupt stop reports the run it interrupted on $name", ({ queued, stop }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("mcp-thread-stop");
      const layerAdapters = ProviderAdapterRegistry.layerSingle(liveAdapter(cwd));
      const layerDatabase = SqlitePersistence.layerMemory;
      const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
        { name: "mcp-thread-stop" },
        layerAdapters,
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const layerThreads = ThreadManagementService.layer.pipe(
        Layer.provideMerge(layerOrchestrator),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      );
      const layerTest = layerOrchestratorService.pipe(
        Layer.provideMerge(layerThreads),
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerAdapters,
            ServerSettings.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(CommandRunner.CommandRunner)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const send = (text: string, type: "start_immediately" | "queue_after_active") =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send:${text}`),
            threadId,
            messageId: MessageId.make(`message:${text}`),
            text,
            attachments: [],
            dispatchMode: { type },
            createdBy: "user",
            creationSource: "web",
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:mcp-stop"),
          title: "Stop",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const running = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* send("work", "start_immediately");
        yield* worker.drain();
        yield* Fiber.join(running);
        if (queued) yield* send("later", "queue_after_active");
        const before = yield* orchestrator.getThreadProjection(threadId);
        const runningRun = before.runs.find((run) => run.status === "running")!;
        assert.equal(before.runs.filter((run) => run.status === "queued").length, queued ? 1 : 0);
        // A task the thread delegated, running when the thread is stopped.
        const childRunning = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId !== threadId &&
              event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate"),
          parentThreadId: threadId,
          parentRunId: runningRun.id,
          parentNodeId: runningRun.rootNodeId!,
          task: "child work",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* worker.drain();
        yield* Fiber.join(childRunning);
        const childThreadId = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!
          .childThreadId!;

        const stopped = yield* service.interruptThread(client, {
          threadId,
          stop: true,
          clientRequestId: "stop",
          ...(stop.reason === undefined ? {} : { reason: stop.reason }),
        });
        assert.deepEqual(stopped, {
          threadId,
          runId: runningRun.id,
          status: "interrupt_requested",
        });
        // An agent's Stop must not read as the user's, on its thread or a task it delegated.
        const interruptMessages = (id: ThreadId) =>
          orchestrator
            .getThreadProjection(id)
            .pipe(
              Effect.map(({ turnItems }) =>
                turnItems.flatMap((item) =>
                  item.type === "run_interrupt_request" ? [item.message] : [],
                ),
              ),
            );
        assert.deepEqual(yield* interruptMessages(threadId), [stop.message]);
        assert.deepEqual(yield* interruptMessages(childThreadId), [
          `Stopped with its parent: ${stop.message}`,
        ]);
      }).pipe(Effect.provide(layerTest));
    }),
  );
});

describe("OrchestratorMcpService capacity and automatic placement", () => {
  const GIB = 1024 ** 3;
  const localEnvId = EnvironmentId.make("env:local-mcp");
  const peerEnvId = EnvironmentId.make("env:peer-mcp");
  const projectId = ProjectId.make("project:placement");
  const parentThreadId = ThreadId.make("thread:placement-parent");
  const parentRunId = RunId.make("run:placement-parent");
  const parentNodeId = NodeId.make("node:placement-parent");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const repoIdentity: RepositoryIdentity = {
    canonicalKey: "github.com/gigazoro/codeship",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/gigazoro/codeship.git",
    },
  };
  const projectRecord: Project = {
    id: projectId,
    title: "CodeShip",
    workspaceRoot: "/workspace/codeship",
    repositoryIdentity: repoIdentity,
    faviconPath: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    projectIcon: null,
    scripts: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-11-28T00:00:00Z",
    updatedAt: "2026-11-28T00:00:00Z",
    deletedAt: null,
  };
  const scope: McpInvocationScope = {
    environmentId: localEnvId,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
    requestNamespace: "placement-test",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "session:placement",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
  };
  const parentProjection = (
    subagents: OrchestrationV2ThreadProjection["subagents"] = [],
    tags: ReadonlyArray<string> = [],
  ) =>
    ({
      thread: {
        id: parentThreadId,
        projectId,
        tags,
        title: "Parent",
        createdBy: "user",
        lineage: { rootThreadId: parentThreadId },
        providerInstanceId: codexInstanceId,
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "main",
        worktreePath: "/workspace/codeship",
      },
      runs: [
        {
          id: parentRunId,
          ordinal: 1,
          status: "running",
          providerInstanceId: codexInstanceId,
          rootNodeId: parentNodeId,
        },
      ],
      subagents,
      contextTransfers: [],
    }) as unknown as OrchestrationV2ThreadProjection;

  it.effect("reports live machine capacity telemetry in capabilities()", () =>
    Effect.gen(function* () {
      const implThread = ThreadId.make("thread:active-impl");
      const planThread = ThreadId.make("thread:active-plan");
      const parked = [
        {
          environmentId: peerEnvId,
          label: "Laptop",
          repoKey: repoIdentity.canonicalKey,
          count: 1,
          threadIds: [ThreadId.make("thread:parked")],
          lastAnswerAgeMs: 700_000,
        },
      ];
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(RepoConcurrencyAdmission.RepoConcurrencyAdmission)({
          parkedImplementationSlots: Effect.succeed(parked),
          lastObservedFleetSeats: Effect.succeed(2),
          recentDecisions: Effect.succeed([]),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadRecords: () => Effect.succeed(parentProjection()),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getWithRepositoryIdentity: () => Effect.succeedSome(projectRecord),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(CommandRunner.CommandRunner)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.succeed(HostResources.HostResources, {
          read: Effect.succeed({
            sampledAt: 1_000,
            cpuUtilization: 0.25,
            cpuCount: 12,
            availableMemoryBytes: 30 * GIB,
            totalMemoryBytes: 64 * GIB,
            loadAverage: [3.0, 2.5, 2.0] as const,
          }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getActiveTurnWorkspaces: () =>
            Effect.succeed([
              { threadId: implThread, projectId, worktreePath: "/wt/impl" },
              { threadId: planThread, projectId, worktreePath: "/wt/plan" },
            ]),
          getOpenCommandTasks: Effect.succeed([
            {
              parentThreadId: implThread,
              taskId: NodeId.make("cmd:land"),
              threadTitle: "Impl",
              threadClosed: null,
              label: "land",
              command: "node .github/scripts/landing-turn.cjs land",
              cwd: "/wt/impl",
            },
          ]),
          getThread: (threadId) =>
            Effect.succeed({
              projectId,
              interactionMode: threadId === planThread ? "plan" : "default",
            } as unknown as OrchestrationV2AppThread),
        }),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.capabilities(scope);
        assert.isDefined(result.capacity);
        assert.equal(result.capacity?.cpuCores, 12);
        assert.equal(result.capacity?.loadAverage1m, 3.0);
        assert.equal(result.capacity?.loadPerCore, 0.25);
        assert.equal(result.capacity?.checkSlots, 2);
        assert.equal(result.capacity?.freeCheckSlots, 2);
        assert.equal(result.capacity?.activeLandingCommands, 0);
        assert.equal(result.capacity?.activeThreads, 2);
        assert.equal(result.capacity?.memoryShort, false);
        assert.deepEqual(result.capacity?.activeImplementationThreadsByRepo, {
          "github.com/gigazoro/codeship": 1,
        });
        assert.deepEqual(
          (yield* encodeCapabilities(result)).capacity?.parkedImplementationSlots,
          parked,
        );
        const forwarded = yield* service.capabilities({
          ...scope,
          thread: undefined,
          client: { sessionId: "peer", label: "Peer", linked: true, access: "full-access" },
        });
        assert.isUndefined(forwarded.capacity?.parkedImplementationSlots);
        assert.isString(result.capacity?.bootId);
        assert.equal(
          (yield* encodeCapabilities(forwarded)).capacity?.bootId,
          result.capacity?.bootId,
        );
      }).pipe(
        Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))),
        withIsolatedMachineChecks,
      );
    }),
  );

  it.effect(
    "delegateTask places before local admission: a full machine sends work to a free peer, and pinned, retry, unpushed-main, unit-with-a-seat, or less-loaded cases stay local",
    () =>
      Effect.gen(function* () {
        const runScenario = (input: {
          readonly localLoad1m: number;
          readonly peerLoad1m: number;
          readonly delegateTarget?: { readonly environmentId?: EnvironmentId };
          readonly hasReceipt?: boolean;
          readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
          readonly headPushed?: boolean;
          readonly remoteRefusal?: OrchestratorMcpFailure["code"];
          readonly refusedAfterRecord?: boolean;
          /** Every implementation seat here is taken. */
          readonly localFull?: boolean;
          /** The parent is implementation work, so its child joins the parent's landing unit. */
          readonly parentImplementation?: boolean;
          /** The parent's turn is a person's own request. */
          readonly personRequested?: boolean;
          /** Local admission refuses every start it is asked about. */
          readonly admissionRefuses?: boolean;
        }) =>
          Effect.gen(function* () {
            const delegatedRemotely = yield* Ref.make<ReadonlyArray<EnvironmentId>>([]);
            const admissionChecks = yield* Ref.make(0);
            const parentTags = input.parentImplementation === true ? [] : ["Brainstorm"];
            const dispatchedLocally = yield* Ref.make(0);
            const peerProbes = yield* Ref.make(0);
            const remoteTaskId = NodeId.make("node:remote-placed");
            const peerLink: PeerLinkSummary = {
              environmentId: peerEnvId,
              label: "VPS",
              urls: ["https://vps.example.test"],
              access: "full-access",
              status: "reachable",
              lastReachedAt: DateTime.makeUnsafe("2026-11-28T00:00:00Z"),
              lastError: null,
              linkedAt: DateTime.makeUnsafe("2026-11-28T00:00:00Z"),
              expiresAt: DateTime.makeUnsafe("2027-11-28T00:00:00Z"),
            };
            const codexProvider: ServerProvider = {
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              displayName: "Codex",
              enabled: true,
              status: "ready",
              installed: true,
              auth: { status: "authenticated" },
              checkedAt: "2026-11-28T00:00:00Z",
              version: "1.0.0",
              slashCommands: [],
              skills: [],
              models: [
                {
                  slug: "gpt-5.4",
                  name: "GPT 5.4",
                  isCustom: false,
                  capabilities: null,
                },
              ],
            };
            let createdRemoteSubagent: OrchestrationV2ThreadProjection["subagents"][number] | null =
              null;

            const dependencies = Layer.mergeAll(
              NodeServices.layer,
              ServerSettings.layerTest(input.serverSettings),
              input.admissionRefuses === true
                ? RepoConcurrencyAdmission.layerTest(() =>
                    Ref.update(admissionChecks, (n) => n + 1).pipe(
                      Effect.as({
                        allowed: false,
                        activeCount: 4,
                        requestedCount: 1,
                        limit: 4,
                        repoKey: "github.com/gigazoro/codeship",
                        breakdown: [],
                      }),
                    ),
                  )
                : Layer.empty,
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([codexProvider]),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([codexInstanceId]),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadEventSequence: () => Effect.succeed(0),
                getThreadRecords: () =>
                  Effect.succeed(
                    parentProjection(
                      createdRemoteSubagent === null ? [] : [createdRemoteSubagent],
                      parentTags,
                    ),
                  ),
                hasReceipt: () =>
                  Ref.get(delegatedRemotely).pipe(
                    Effect.map(
                      (envs) =>
                        (input.hasReceipt ?? false) ||
                        (input.refusedAfterRecord === true && envs.length > 0),
                    ),
                  ),
                getThreadShell: () => Effect.succeed(null),
                dispatch: () =>
                  Ref.update(dispatchedLocally, (n) => n + 1).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new OrchestratorProjectionError({
                          threadId: parentThreadId,
                          cause: new Error("local-dispatch-sentinel"),
                        }),
                      ),
                    ),
                  ),
              }),
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedSome(projectRecord),
                getWithRepositoryIdentity: () => Effect.succeedSome(projectRecord),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(RemoteDelegation.RemoteDelegation)({
                delegate: (_scope, _parent, delegateInput) =>
                  Effect.gen(function* () {
                    yield* Ref.update(delegatedRemotely, (envs) => [
                      ...envs,
                      delegateInput.target.environmentId,
                    ]);
                    if (input.remoteRefusal !== undefined)
                      return yield* new OrchestratorMcpFailure({
                        code: input.remoteRefusal,
                        message: "refused by the peer",
                      });
                    createdRemoteSubagent = {
                      id: remoteTaskId,
                      threadId: parentThreadId,
                      origin: "app_owned",
                      childThreadId: null,
                      remoteChild: {
                        environmentId: delegateInput.target.environmentId,
                        threadId: ThreadId.make("thread:remote-child"),
                        label: "VPS",
                      },
                      driver: ProviderDriverKind.make("remote"),
                      model: "gpt-5.4",
                      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                      status: "running",
                      result: null,
                    } as unknown as OrchestrationV2ThreadProjection["subagents"][number];
                    return { taskId: remoteTaskId };
                  }),
                runStatus: () => Effect.succeed(null),
              }),
              Layer.mock(CommandRunner.CommandRunner)({}),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
              Layer.succeed(HostResources.HostResources, {
                read: Effect.succeed({
                  sampledAt: 1_000,
                  cpuUtilization: 0.5,
                  cpuCount: 8,
                  availableMemoryBytes: 24 * GIB,
                  totalMemoryBytes: 32 * GIB,
                  loadAverage: [input.localLoad1m, input.localLoad1m, input.localLoad1m] as const,
                }),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getActiveTurnWorkspaces: () => Effect.succeed([]),
                getOpenCommandTasks: Effect.succeed([]),
                getRunUserMessages: () =>
                  Effect.succeed(
                    input.personRequested === true
                      ? [
                          {
                            id: "message:turn",
                            role: "user",
                            createdBy: "user",
                            creationSource: "web",
                          } as OrchestrationV2ConversationMessage,
                        ]
                      : [],
                  ),
                runHasAgentAnswer: () => Effect.succeed(false),
                getThreadOrigin: () =>
                  Effect.succeed({ startedByScheduledTask: false, launchedByThreadId: null }),
                getThreadShell: () => Effect.succeed(null),
              }),
              Layer.mock(PeerForwarding.PeerForwarding)({
                readCapabilities: () =>
                  Ref.update(peerProbes, (n) => n + 1).pipe(
                    Effect.as({
                      parentThreadId: null,
                      inheritedProviderInstanceId: null,
                      inheritedModel: null,
                      inheritedOptions: [],
                      runtimeMode: "full-access" as const,
                      interactionMode: "default" as const,
                      providers: [
                        {
                          providerInstanceId: codexInstanceId,
                          driverKind: ProviderDriverKind.make("codex"),
                          displayName: "Codex",
                          models: [{ id: "gpt-5.4" }],
                          canRunChildTask: true,
                          canRunCrossProviderChildTask: true,
                          constraints: [],
                        },
                      ],
                      capacity: {
                        loadAverage1m: input.peerLoad1m,
                        cpuCores: 8,
                        loadPerCore: input.peerLoad1m / 8,
                        activeThreads: 0,
                        activeLandingCommands: 0,
                        checkSlots: 4,
                        freeCheckSlots: 4,
                        availableMemoryBytes: 24 * GIB,
                        totalMemoryBytes: 32 * GIB,
                        memoryShort: false,
                        activeImplementationThreadsByRepo: {},
                      },
                      features: {
                        appOwnedSubagents: true,
                        asyncPolling: true,
                        cancellation: true,
                        batchThreadCreation: true,
                        threadManagement: true,
                        incrementalThreadRead: true,
                        scheduledTasks: true,
                        maxBatchThreads: 20,
                      },
                    }),
                  ),
                call: () =>
                  Effect.succeed({
                    projects: [projectRecord],
                    nextCursor: null,
                    total: 1,
                  }) as never,
              }),
            );

            const layer = layerOrchestratorServiceWithGit(
              {
                listWorktreePaths: () => Effect.succeed(["/workspace/codeship"]),
                resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
                execute: ({ args }) => {
                  const command = args.join(" ");
                  // The parent works on main, which placement never pushes.
                  const stdout =
                    command === "branch -r --contains HEAD"
                      ? input.headPushed === false
                        ? ""
                        : "  origin/main\n"
                      : command === "symbolic-ref --quiet --short HEAD"
                        ? "main\n"
                        : undefined;
                  return stdout === undefined
                    ? Effect.die(`Unexpected git args: ${command}`)
                    : Effect.succeed({ code: 0, stdout, stderr: "" } as never);
                },
                pushCurrentBranch: () => Effect.die("must not push the parent's main"),
              },
              MemoryAdmission.layerTest(),
              [peerLink],
            ).pipe(Layer.provide(dependencies));

            const outcome = yield* Effect.gen(function* () {
              const service = yield* OrchestratorMcpService.OrchestratorMcpService;
              return yield* service
                .delegateTask(scope, {
                  task: "Implement feature",
                  role: "implementation",
                  isolation: "worktree",
                  ...(input.delegateTarget === undefined ? {} : { target: input.delegateTarget }),
                })
                .pipe(Effect.result);
            }).pipe(
              Effect.provide(
                Layer.merge(
                  layer,
                  ConfigProvider.layer(
                    ConfigProvider.fromEnv({
                      env:
                        input.localFull === true
                          ? { T3CODE_MACHINE_IMPLEMENTATION_SLOTS: "0" }
                          : {},
                    }),
                  ),
                ),
              ),
              withIsolatedMachineChecks,
            );

            return {
              outcome,
              remoteEnvs: yield* Ref.get(delegatedRemotely),
              localDispatches: yield* Ref.get(dispatchedLocally),
              peerProbes: yield* Ref.get(peerProbes),
              admissionChecks: yield* Ref.get(admissionChecks),
            };
          });

        // 1. Every seat here taken, peer idle, unpinned -> routed to peer.
        const offloaded = yield* runScenario({ localLoad1m: 12, peerLoad1m: 0.5, localFull: true });
        assert.equal(offloaded.outcome._tag, "Success");
        assert.deepEqual(offloaded.remoteEnvs, [peerEnvId]);
        assert.equal(offloaded.localDispatches, 0);

        // 1b. Placement runs before local admission: a full machine never refuses work a free peer
        // can run, and is not asked.
        const placedFirst = yield* runScenario({
          localLoad1m: 12,
          peerLoad1m: 0.5,
          localFull: true,
          admissionRefuses: true,
        });
        assert.equal(placedFirst.outcome._tag, "Success");
        assert.deepEqual(placedFirst.remoteEnvs, [peerEnvId]);
        assert.equal(placedFirst.admissionChecks, 0);

        // 1c. A peer named by target.environmentId is not refused by the seats here.
        const explicitPeer = yield* runScenario({
          localLoad1m: 12,
          peerLoad1m: 0.5,
          localFull: true,
          admissionRefuses: true,
          delegateTarget: { environmentId: peerEnvId },
        });
        assert.equal(explicitPeer.outcome._tag, "Success");
        assert.deepEqual(explicitPeer.remoteEnvs, [peerEnvId]);
        assert.equal(explicitPeer.admissionChecks, 0);

        // 2. Local overloaded, peer idle, but target.environmentId explicitly pins local -> stays local.
        const pinnedLocal = yield* runScenario({
          localLoad1m: 12,
          peerLoad1m: 0.5,
          localFull: true,
          delegateTarget: { environmentId: localEnvId },
        });
        assert.deepEqual(pinnedLocal.remoteEnvs, []);
        assert.equal(pinnedLocal.localDispatches, 1);
        assert.equal(pinnedLocal.peerProbes, 0);

        // 3. Local idle, peer overloaded, unpinned -> stays local.
        const localWins = yield* runScenario({ localLoad1m: 0.5, peerLoad1m: 12 });
        assert.deepEqual(localWins.remoteEnvs, []);
        assert.equal(localWins.localDispatches, 1);

        // 4. Retry of an already-accepted local delegation skips automatic placement.
        const retryLocal = yield* runScenario({
          localLoad1m: 12,
          peerLoad1m: 0.5,
          localFull: true,
          hasReceipt: true,
        });
        assert.deepEqual(retryLocal.remoteEnvs, []);
        assert.equal(retryLocal.localDispatches, 1);
        assert.equal(retryLocal.peerProbes, 0);

        // 5. A role's model setting does not hold the work here: the peer picks the role's model.
        const roleSelected = yield* runScenario({
          localLoad1m: 12,
          peerLoad1m: 0.5,
          localFull: true,
          serverSettings: {
            delegatedTaskModelSelections: {
              implementation: { instanceId: codexInstanceId, model: "gpt-5.4" },
            },
          },
        });
        assert.deepEqual(roleSelected.remoteEnvs, [peerEnvId]);
        assert.equal(roleSelected.localDispatches, 0);

        // 6. An unpushed HEAD on main is not published by placement, so it starts here.
        const unpushedLocal = yield* runScenario({
          localLoad1m: 12,
          peerLoad1m: 0.5,
          localFull: true,
          headPushed: false,
        });
        assert.deepEqual(unpushedLocal.remoteEnvs, []);
        assert.equal(unpushedLocal.localDispatches, 1);

        // 7. A peer that has no usable account refuses before its thread exists -> starts here.
        const refusedThere = yield* runScenario({
          localLoad1m: 12,
          peerLoad1m: 0.5,
          localFull: true,
          remoteRefusal: "auto_mode_unavailable",
        });
        assert.deepEqual(refusedThere.remoteEnvs, [peerEnvId]);
        assert.equal(refusedThere.localDispatches, 1);

        // 8. A peer whose answer was lost may have started it, so it is not started twice.
        const failedThere = yield* runScenario({
          localLoad1m: 12,
          peerLoad1m: 0.5,
          localFull: true,
          remoteRefusal: "no_answer",
        });
        assert.equal(failedThere.localDispatches, 0);

        // 9. A refusal after the remote request is on record is reported, not replayed as a start here.
        const refusedAfterRecord = yield* runScenario({
          localLoad1m: 12,
          peerLoad1m: 0.5,
          localFull: true,
          remoteRefusal: "provider_unavailable",
          refusedAfterRecord: true,
        });
        assert.equal(refusedAfterRecord.outcome._tag, "Failure");
        assert.equal(refusedAfterRecord.localDispatches, 0);

        // 10. A child of an implementation chat joins its landing unit, which only that chat's
        // machine holds, so it starts there even when every seat there is taken.
        const inUnit = yield* runScenario({
          localLoad1m: 12,
          peerLoad1m: 0.5,
          localFull: true,
          parentImplementation: true,
        });
        assert.deepEqual(inUnit.remoteEnvs, []);
        assert.equal(inUnit.localDispatches, 1);
        assert.equal(inUnit.peerProbes, 0);

        // 11. A person's own request passes the cap here, which no peer honours, so it stays.
        const personal = yield* runScenario({
          localLoad1m: 12,
          peerLoad1m: 0.5,
          localFull: true,
          personRequested: true,
        });
        assert.deepEqual(personal.remoteEnvs, []);
        assert.equal(personal.localDispatches, 1);
        assert.equal(personal.peerProbes, 0);
      }),
  );

  it.effect(
    "delegateTask enforces the repo concurrency cap while honoring exemptions, read-only roles, retries, and remote forwarding",
    () =>
      Effect.gen(function* () {
        const codexProvider: ServerProvider = {
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          enabled: true,
          status: "ready",
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-11-28T00:00:00Z",
          version: "1.0.0",
          slashCommands: [],
          skills: [],
          models: [
            {
              slug: "gpt-5.4",
              name: "GPT 5.4",
              isCustom: false,
              capabilities: null,
            },
          ],
        };

        const runDelegate = (input: {
          readonly activeCount: number;
          readonly hasReceipt?: boolean;
          readonly role?: "implementation" | "review" | "research" | "design";
          readonly interactionMode?: "default" | "plan";
          readonly capExemption?: "broken_main" | "incident";
          readonly targetEnvironmentId?: EnvironmentId;
          readonly memoryShort?: boolean;
          /** What the named machine answers instead of starting the task. */
          readonly remoteRefusal?: "repo_capacity_full" | "memory_short" | "provider_unavailable";
          /** Who wrote the message that began the parent's turn; unset leaves no projection store. */
          readonly turnStartedBy?: "person" | "agent";
          readonly isolation?: "shared" | "worktree";
          readonly parentWorktreePath?: string;
        }) =>
          Effect.gen(function* () {
            const dispatchedLocally = yield* Ref.make(0);
            const dispatchedTags = yield* Ref.make<
              ReadonlyArray<ReadonlyArray<string> | undefined>
            >([]);
            const dispatchedBypasses = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
            const checkedCheckouts: Array<string | null | undefined> = [];
            const parentRecords = (
              subagents: OrchestrationV2ThreadProjection["subagents"],
            ): OrchestrationV2ThreadProjection => {
              const records = parentProjection(subagents);
              return {
                ...records,
                thread: {
                  ...records.thread,
                  createdBy: "user",
                  lineage: { rootThreadId: parentThreadId },
                  worktreePath: input.parentWorktreePath ?? null,
                },
              } as OrchestrationV2ThreadProjection;
            };
            const projectionStore =
              input.turnStartedBy === undefined
                ? Layer.empty
                : Layer.mock(ProjectionStore.ProjectionStoreV2)({
                    getActiveTurnWorkspaces: () => Effect.succeed([]),
                    getOpenCommandTasks: Effect.succeed([]),
                    getRunUserMessages: () =>
                      Effect.succeed([
                        {
                          id: "message:turn",
                          role: "user",
                          createdBy: input.turnStartedBy === "person" ? "user" : "agent",
                          creationSource: input.turnStartedBy === "person" ? "web" : "mcp",
                        } as OrchestrationV2ConversationMessage,
                      ]),
                    runHasAgentAnswer: () => Effect.succeed(false),
                    getThreadOrigin: () =>
                      Effect.succeed({ startedByScheduledTask: false, launchedByThreadId: null }),
                    getThreadShell: () => Effect.succeed(null),
                  });
            const remoteDelegations = yield* Ref.make<
              ReadonlyArray<{
                readonly environmentId: EnvironmentId;
                readonly role?: string;
                readonly capExemption?: string;
              }>
            >([]);
            const remoteTaskId = NodeId.make("node:remote-cap");
            let createdRemoteSubagent: OrchestrationV2ThreadProjection["subagents"][number] | null =
              null;

            const dependencies = Layer.mergeAll(
              NodeServices.layer,
              ServerSettings.layerTest(),
              RepoConcurrencyAdmission.layerTest(({ requestedCount, checkoutPath }) =>
                Effect.sync(() => checkedCheckouts.push(checkoutPath)).pipe(
                  Effect.as({
                    allowed: input.activeCount + (requestedCount ?? 1) <= 4,
                    activeCount: input.activeCount,
                    requestedCount: requestedCount ?? 1,
                    limit: 4,
                    repoKey: "github.com/pingdotgg/t3code",
                    breakdown: [
                      { environmentId: "local", label: "local", count: input.activeCount },
                    ],
                  }),
                ),
              ),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([codexProvider]),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([codexInstanceId]),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadEventSequence: () => Effect.succeed(0),
                getThreadRecords: () =>
                  Effect.succeed(
                    parentRecords(createdRemoteSubagent === null ? [] : [createdRemoteSubagent]),
                  ),
                hasReceipt: () => Effect.succeed(input.hasReceipt ?? false),
                getThreadShell: () => Effect.succeed(null),
                dispatch: (command) =>
                  Ref.update(dispatchedLocally, (n) => n + 1).pipe(
                    Effect.andThen(
                      Ref.update(dispatchedTags, (items) => [
                        ...items,
                        command.type === "delegated_task.request" ? command.tags : undefined,
                      ]),
                    ),
                    Effect.andThen(
                      Ref.update(dispatchedBypasses, (items) => [
                        ...items,
                        command.type === "delegated_task.request"
                          ? command.repoCapBypass
                          : undefined,
                      ]),
                    ),
                    Effect.andThen(
                      Effect.fail(
                        new OrchestratorProjectionError({
                          threadId: parentThreadId,
                          cause: new Error("local-dispatch-sentinel"),
                        }),
                      ),
                    ),
                  ),
              }),
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedSome(projectRecord),
                getWithRepositoryIdentity: () => Effect.succeedSome(projectRecord),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(RemoteDelegation.RemoteDelegation)({
                runStatus: () => Effect.succeed("running" as const),
                delegate: (_scope, _parent, delegateInput) =>
                  Effect.gen(function* () {
                    yield* Ref.update(remoteDelegations, (items) => [
                      ...items,
                      {
                        environmentId: delegateInput.target.environmentId,
                        ...(delegateInput.role === undefined ? {} : { role: delegateInput.role }),
                        ...(delegateInput.capExemption === undefined
                          ? {}
                          : { capExemption: delegateInput.capExemption }),
                      },
                    ]);
                    if (input.remoteRefusal !== undefined) {
                      return yield* new OrchestratorMcpFailure({
                        code: input.remoteRefusal,
                        message: "Refused there.",
                        ...(input.remoteRefusal === "repo_capacity_full"
                          ? { gateFailure: "machine_full" as const }
                          : {}),
                      });
                    }
                    createdRemoteSubagent = {
                      id: remoteTaskId,
                      threadId: parentThreadId,
                      origin: "app_owned",
                      childThreadId: null,
                      remoteChild: {
                        environmentId: delegateInput.target.environmentId,
                        threadId: ThreadId.make("thread:remote-cap-child"),
                        label: "VPS",
                      },
                      driver: ProviderDriverKind.make("remote"),
                      model: "gpt-5.4",
                      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
                      status: "running",
                      result: null,
                    } as unknown as OrchestrationV2ThreadProjection["subagents"][number];
                    return { taskId: remoteTaskId };
                  }),
              }),
              Layer.mock(CommandRunner.CommandRunner)({}),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
              projectionStore,
            );

            const layer = layerOrchestratorServiceWithGit(
              {
                listWorktreePaths: () => Effect.succeed(["/workspace/codeship"]),
                resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
              },
              MemoryAdmission.layerTest(
                input.memoryShort === true
                  ? {
                      kind: "available",
                      totalBytes: 8 * 1024 ** 3,
                      availableBytes: 1024 ** 3,
                      reserveBytes: 2 * 1024 ** 3,
                    }
                  : null,
              ),
            ).pipe(Layer.provide(dependencies));

            const outcome = yield* Effect.gen(function* () {
              const service = yield* OrchestratorMcpService.OrchestratorMcpService;
              return yield* service
                .delegateTask(scope, {
                  task: "Do work",
                  role: input.role ?? "implementation",
                  isolation: input.isolation ?? "worktree",
                  ...(input.interactionMode === undefined
                    ? {}
                    : { interactionMode: input.interactionMode }),
                  ...(input.capExemption === undefined ? {} : { capExemption: input.capExemption }),
                  ...(input.targetEnvironmentId === undefined
                    ? {}
                    : { target: { environmentId: input.targetEnvironmentId } }),
                })
                .pipe(Effect.result);
            }).pipe(Effect.provide(layer));

            return {
              outcome,
              localDispatches: yield* Ref.get(dispatchedLocally),
              dispatchedTags: yield* Ref.get(dispatchedTags),
              dispatchedBypasses: yield* Ref.get(dispatchedBypasses),
              remoteDelegations: yield* Ref.get(remoteDelegations),
              checkedCheckouts,
            };
          });

        // 3/4 active -> 4th implementation task proceeds to dispatch without non-impl tags.
        const fourth = yield* runDelegate({ activeCount: 3 });
        assert.equal(fourth.localDispatches, 1);
        assert.deepEqual(fourth.dispatchedTags, [undefined]);

        // 4/4 active -> 5th ordinary implementation task is rejected before dispatch.
        const fifth = yield* runDelegate({ activeCount: 4 });
        assert.equal(fifth.outcome._tag, "Failure");
        if (fifth.outcome._tag === "Failure") {
          assert.equal(fifth.outcome.failure.code, "repo_capacity_full");
        }
        assert.equal(fifth.localDispatches, 0);

        // At 4/4 active: a person's own turn passes and records why; an agent's message does not.
        const personRequested = yield* runDelegate({ activeCount: 4, turnStartedBy: "person" });
        assert.deepEqual(personRequested.dispatchedBypasses, ["user_requested"]);
        const agentRequested = yield* runDelegate({ activeCount: 4, turnStartedBy: "agent" });
        assert.equal(agentRequested.outcome._tag, "Failure");
        if (agentRequested.outcome._tag === "Failure") {
          assert.equal(agentRequested.outcome.failure.code, "repo_capacity_full");
        }
        assert.equal(agentRequested.localDispatches, 0);
        const exempted = yield* runDelegate({ activeCount: 4, capExemption: "incident" });
        assert.deepEqual(exempted.dispatchedBypasses, ["incident"]);
        const underCap = yield* runDelegate({ activeCount: 3, turnStartedBy: "person" });
        assert.deepEqual(underCap.dispatchedBypasses, [undefined]);

        // At 4/4 active: review, research, design bypass the cap AND stamp their role tag.
        for (const role of ["review", "research", "design"] as const) {
          const allowedRole = yield* runDelegate({ activeCount: 4, role });
          assert.equal(allowedRole.localDispatches, 1);
          assert.deepEqual(allowedRole.dispatchedTags, [[role]]);
        }
        // A shared child works in its parent's checkout; an isolated one gets a worktree of the
        // project's own repository, so its parent's checkout says nothing about where it counts.
        const shared = yield* runDelegate({
          activeCount: 0,
          isolation: "shared",
          parentWorktreePath: "/workspace/other-repo",
        });
        assert.deepEqual(shared.checkedCheckouts, ["/workspace/other-repo"]);
        const isolated = yield* runDelegate({
          activeCount: 0,
          parentWorktreePath: "/workspace/other-repo",
        });
        assert.deepEqual(isolated.checkedCheckouts, [undefined]);

        const plan = yield* runDelegate({ activeCount: 4, interactionMode: "plan" });
        assert.equal(plan.localDispatches, 1);
        const retry = yield* runDelegate({ activeCount: 4, hasReceipt: true });
        assert.equal(retry.localDispatches, 1);

        // Two concurrent delegate_task calls racing at 3/4 against live RepoConcurrencyAdmission:
        // exactly 1 enters dispatch while the 2nd fails with repo_capacity_full.
        const firstDispatchEntered = yield* Deferred.make<void>();
        const releaseFirstDispatch = yield* Deferred.make<void>();
        const concurrentDispatches = yield* Ref.make(0);
        const existingThreads = new Map<ThreadId, OrchestrationV2AppThread>(
          (["thread:live-1", "thread:live-2", "thread:live-3"] as const).map((id) => [
            ThreadId.make(id),
            {
              projectId,
              interactionMode: "default",
              archivedAt: null,
            } as unknown as OrchestrationV2AppThread,
          ]),
        );
        const liveAdmissionDeps = Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "linux" as NodeJS.Platform),
          MemoryAdmission.layerTest(),
          Layer.succeed(HostResources.HostResources, {
            read: Effect.succeed({
              sampledAt: 1_000,
              cpuUtilization: 0.1,
              cpuCount: 8,
              availableMemoryBytes: 24 * 1024 ** 3,
              totalMemoryBytes: 32 * 1024 ** 3,
              loadAverage: [1, 1, 1] as const,
            }),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeedSome(projectRecord),
            getWithRepositoryIdentity: () => Effect.succeedSome(projectRecord),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getActiveTurnWorkspaces: () =>
              Effect.succeed(
                [...existingThreads.keys()].map((threadId) => ({
                  threadId,
                  projectId,
                  worktreePath: null,
                })),
              ),
            getOpenCommandTasks: Effect.succeed([]),
            getThread: (threadId) => {
              const found = existingThreads.get(threadId);
              return found === undefined
                ? Effect.fail(new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }))
                : Effect.succeed(found);
            },
          }),
        );
        const raceDeps = Layer.mergeAll(
          NodeServices.layer,
          ServerSettings.layerTest(),
          RepoConcurrencyAdmission.layerLive().pipe(Layer.provide(liveAdmissionDeps)),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([codexProvider]),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([codexInstanceId]),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            getThreadRecords: () => Effect.succeed(parentProjection()),
            hasReceipt: () => Effect.succeed(false),
            getThreadShell: () => Effect.succeed(null),
            dispatch: () =>
              Effect.gen(function* () {
                const count = yield* Ref.updateAndGet(concurrentDispatches, (n) => n + 1);
                if (count === 1) {
                  yield* Deferred.succeed(firstDispatchEntered, undefined);
                  yield* Deferred.await(releaseFirstDispatch);
                }
                return yield* new OrchestratorProjectionError({
                  threadId: parentThreadId,
                  cause: new Error("race-dispatch-sentinel"),
                });
              }),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeedSome(projectRecord),
            getWithRepositoryIdentity: () => Effect.succeedSome(projectRecord),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({
            runStatus: () => Effect.succeed("running" as const),
          }),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const raceLayer = layerOrchestratorServiceWithGit({
          listWorktreePaths: () => Effect.succeed(["/workspace/codeship"]),
          resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
        }).pipe(Layer.provide(raceDeps));
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const first = yield* service
            .delegateTask(scope, { task: "Race 1", role: "implementation", isolation: "worktree" })
            .pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(firstDispatchEntered);
          const second = yield* service
            .delegateTask(scope, { task: "Race 2", role: "implementation", isolation: "worktree" })
            .pipe(Effect.result);
          assert.equal(second._tag, "Failure");
          if (second._tag === "Failure") {
            assert.equal(second.failure.code, "repo_capacity_full");
          }
          yield* Deferred.succeed(releaseFirstDispatch, undefined);
          yield* Fiber.join(first);
          assert.equal(yield* Ref.get(concurrentDispatches), 1);
        }).pipe(Effect.provide(raceLayer));

        // At 4/4 active: broken_main and incident exemptions proceed and forward to RemoteDelegation.
        const remoteBrokenMain = yield* runDelegate({
          activeCount: 4,
          capExemption: "broken_main",
          targetEnvironmentId: peerEnvId,
        });
        assert.equal(remoteBrokenMain.outcome._tag, "Success");
        assert.deepEqual(remoteBrokenMain.remoteDelegations, [
          { environmentId: peerEnvId, role: "implementation", capExemption: "broken_main" },
        ]);

        const remoteIncident = yield* runDelegate({
          activeCount: 4,
          capExemption: "incident",
          targetEnvironmentId: peerEnvId,
        });
        assert.equal(remoteIncident.outcome._tag, "Success");
        assert.deepEqual(remoteIncident.remoteDelegations, [
          { environmentId: peerEnvId, role: "implementation", capExemption: "incident" },
        ]);

        // Full seats and short memory here do not refuse work for a named machine: it admits it.
        const remoteOrdinary = yield* runDelegate({
          activeCount: 4,
          memoryShort: true,
          turnStartedBy: "agent",
          targetEnvironmentId: peerEnvId,
        });
        assert.equal(remoteOrdinary.outcome._tag, "Success");
        assert.deepEqual(remoteOrdinary.remoteDelegations, [
          { environmentId: peerEnvId, role: "implementation" },
        ]);
        assert.deepEqual(
          remoteOrdinary.checkedCheckouts,
          [],
          "this machine's seat admission ran for a child on a named machine",
        );
        assert.equal(remoteOrdinary.localDispatches, 0);
        // The same delegation without a named machine, or naming this one, is still refused here.
        for (const targetEnvironmentId of [undefined, localEnvId]) {
          const localOrdinary = yield* runDelegate({
            activeCount: 4,
            memoryShort: true,
            turnStartedBy: "agent",
            ...(targetEnvironmentId === undefined ? {} : { targetEnvironmentId }),
          });
          assert.equal(localOrdinary.outcome._tag, "Failure");
          if (localOrdinary.outcome._tag === "Failure") {
            assert.equal(localOrdinary.outcome.failure.code, "repo_capacity_full");
          }
          assert.equal(localOrdinary.localDispatches, 0);
          assert.deepEqual(localOrdinary.remoteDelegations, []);
        }

        // The named machine's own refusal stays a refusal and says whose decision it was.
        const declinedThere = yield* runDelegate({
          activeCount: 0,
          targetEnvironmentId: peerEnvId,
          remoteRefusal: "repo_capacity_full",
        });
        assert.equal(declinedThere.outcome._tag, "Failure");
        if (declinedThere.outcome._tag === "Failure") {
          assert.equal(declinedThere.outcome.failure.code, "repo_capacity_full");
          assert.include(
            declinedThere.outcome.failure.message,
            `The machine named by target.environmentId (${peerEnvId}) declined the task`,
          );
          assert.include(declinedThere.outcome.failure.message, "Refused there.");
          assert.equal(declinedThere.outcome.failure.gateFailure, "machine_full");
        }
        assert.deepEqual(declinedThere.checkedCheckouts, []);
        const shortThere = yield* runDelegate({
          activeCount: 0,
          targetEnvironmentId: peerEnvId,
          remoteRefusal: "memory_short",
        });
        assert.equal(shortThere.outcome._tag, "Failure");
        if (shortThere.outcome._tag === "Failure") {
          assert.equal(shortThere.outcome.failure.code, "memory_short");
          assert.include(
            shortThere.outcome.failure.message,
            `The machine named by target.environmentId (${peerEnvId}) declined the task`,
          );
        }
        const unavailableThere = yield* runDelegate({
          activeCount: 0,
          targetEnvironmentId: peerEnvId,
          remoteRefusal: "provider_unavailable",
        });
        assert.equal(unavailableThere.outcome._tag, "Failure");
        if (unavailableThere.outcome._tag === "Failure") {
          assert.equal(unavailableThere.outcome.failure.message, "Refused there.");
        }
      }),
  );

  it.effect(
    "createThreads enforces the repo cap across batches, scheduled task tools preserve capExemption, and role-tagged delegates stay excluded from repo capacity",
    () =>
      Effect.gen(function* () {
        const codexProvider: ServerProvider = {
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          enabled: true,
          status: "ready",
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-11-28T00:00:00Z",
          version: "1.0.0",
          slashCommands: [],
          skills: [],
          models: [
            {
              slug: "gpt-5.4",
              name: "GPT 5.4",
              isCustom: false,
              capabilities: null,
            },
          ],
        };

        const runCreateThreads = (input: {
          readonly activeCount: number;
          readonly threads: ReadonlyArray<{
            readonly title: string;
            readonly prompt: string;
            readonly interactionMode?: "default" | "plan";
          }>;
          readonly existingReceiptIndices?: ReadonlyArray<number>;
          readonly capExemption?: "broken_main" | "incident";
          readonly intent?: "review";
        }) =>
          Effect.gen(function* () {
            const dispatched = yield* Ref.make(0);
            const requestedCounts: Array<number> = [];
            const exemptCounts: Array<number | undefined> = [];
            let receiptIndex = 0;
            const dependencies = Layer.mergeAll(
              NodeServices.layer,
              ServerSettings.layerTest(),
              RepoConcurrencyAdmission.layerTest({
                withReservation: (reservation, use) =>
                  Effect.gen(function* () {
                    const req = reservation.requestedCount ?? 1;
                    if (reservation.exempt === true) exemptCounts.push(req);
                    else requestedCounts.push(req);
                    const decision = {
                      allowed: reservation.exempt === true || input.activeCount + req <= 4,
                      activeCount: input.activeCount,
                      requestedCount: req,
                      limit: 4,
                      repoKey: "github.com/pingdotgg/t3code",
                      breakdown: [
                        {
                          environmentId: "local" as const,
                          label: "local",
                          count: input.activeCount,
                        },
                      ],
                    };
                    if (!decision.allowed) return { admitted: false as const, decision };
                    return { admitted: true as const, decision, value: yield* use(decision) };
                  }),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([codexProvider]),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([codexInstanceId]),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadEventSequence: () => Effect.succeed(0),
                getThreadRecords: () => Effect.succeed(parentProjection()),
                hasReceipt: () =>
                  Effect.sync(() => {
                    const index = receiptIndex;
                    receiptIndex += 1;
                    return (input.existingReceiptIndices ?? []).includes(index);
                  }),
                assertProviderInstanceEnabled: () => Effect.void,
                dispatch: () =>
                  Ref.update(dispatched, (n) => n + 1).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new OrchestratorProjectionError({
                          threadId: parentThreadId,
                          cause: new Error("create-thread-dispatch-sentinel"),
                        }),
                      ),
                    ),
                  ),
              }),
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedSome(projectRecord),
                getWithRepositoryIdentity: () => Effect.succeedSome(projectRecord),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(RemoteDelegation.RemoteDelegation)({
                runStatus: () => Effect.succeed("running" as const),
              }),
              Layer.mock(CommandRunner.CommandRunner)({}),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            );

            const layer = layerOrchestratorServiceWithGit({
              listWorktreePaths: () => Effect.succeed(["/workspace/codeship"]),
            }).pipe(Layer.provide(dependencies));
            const outcome = yield* Effect.gen(function* () {
              const service = yield* OrchestratorMcpService.OrchestratorMcpService;
              return yield* service
                .createThreads(scope, {
                  threads:
                    input.intent === undefined
                      ? input.threads
                      : input.threads.map((thread) => ({ ...thread, intent: input.intent })),
                  ...(input.capExemption === undefined ? {} : { capExemption: input.capExemption }),
                })
                .pipe(Effect.result);
            }).pipe(Effect.provide(layer));
            return {
              outcome,
              dispatched: yield* Ref.get(dispatched),
              requestedCounts,
              exemptCounts,
            };
          });

        // 2/4 active + requesting 3 implementation threads -> rejected upfront with 0 dispatched.
        const overBatch = yield* runCreateThreads({
          activeCount: 2,
          threads: [
            { title: "One", prompt: "First" },
            { title: "Two", prompt: "Second" },
            { title: "Three", prompt: "Third" },
          ],
        });
        assert.equal(overBatch.outcome._tag, "Failure");
        if (overBatch.outcome._tag === "Failure") {
          assert.equal(overBatch.outcome.failure.code, "repo_capacity_full");
        }
        assert.equal(overBatch.dispatched, 0);

        // 2/4 active + requesting 2 implementation threads -> allowed through to dispatch.
        const fitsBatch = yield* runCreateThreads({
          activeCount: 2,
          threads: [
            { title: "One", prompt: "First" },
            { title: "Two", prompt: "Second" },
          ],
        });
        assert.isTrue(fitsBatch.dispatched > 0);

        // 3/4 active + mixed batch (1 retry + 1 plan + 1 fresh implementation) -> requests only 1 slot.
        const mixedBatch = yield* runCreateThreads({
          activeCount: 3,
          existingReceiptIndices: [0],
          threads: [
            { title: "Retry", prompt: "Already created" },
            { title: "Plan", prompt: "Design it", interactionMode: "plan" },
            { title: "Fresh", prompt: "New impl" },
          ],
        });
        assert.deepEqual(mixedBatch.requestedCounts, [1]);
        assert.isTrue(mixedBatch.dispatched > 0);

        // 4/4 active + plan-only batch or capExemption:"incident" -> allowed through to dispatch.
        const planBatch = yield* runCreateThreads({
          activeCount: 4,
          threads: [{ title: "Plan", prompt: "Design it", interactionMode: "plan" }],
        });
        assert.isTrue(planBatch.dispatched > 0);

        const incidentBatch = yield* runCreateThreads({
          activeCount: 4,
          capExemption: "incident",
          threads: [{ title: "Hotfix", prompt: "Mitigate incident" }],
        });
        assert.isTrue(incidentBatch.dispatched > 0);
        assert.deepEqual(incidentBatch.exemptCounts, [1]);

        // An urgent batch is never refused, but every implementation member takes a seat to start.
        const brokenMainBatch = yield* runCreateThreads({
          activeCount: 4,
          capExemption: "broken_main",
          threads: [
            { title: "Fix", prompt: "Repair main" },
            { title: "Guard", prompt: "Add the check" },
          ],
        });
        assert.isTrue(brokenMainBatch.dispatched > 0);
        assert.deepEqual(brokenMainBatch.exemptCounts, [2]);

        const reviewBatch = yield* runCreateThreads({
          activeCount: 4,
          intent: "review",
          threads: [{ title: "Review", prompt: "Check the change" }],
        });
        assert.isTrue(reviewBatch.dispatched > 0);
        assert.deepEqual([reviewBatch.requestedCounts, reviewBatch.exemptCounts], [[], []]);

        // saveScheduledTask forwards capExemption and routingConstraints and listScheduledTasks exposes them.
        const savedCapExemptions: Array<string | null | undefined> = [];
        const savedRoutingConstraints: Array<ScheduledTaskUpsertInput["routingConstraints"]> = [];
        const savedRouting = {
          minTier: "deep" as const,
          excludeVendorFamily: "anthropic",
        };
        const savedTask = {
          id: ScheduledTaskId.make("task:cap"),
          title: "Fix broken main",
          prompt: "Repair main",
          enabled: true,
          schedule: { type: "interval" as const, everyMs: 60_000 },
          projectId,
          threadId: null,
          workspaceStrategy: { type: "root" as const },
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          capExemption: "broken_main" as const,
          routingConstraints: savedRouting,
          createdAt: "2026-11-28T00:00:00Z",
          updatedAt: "2026-11-28T00:00:00Z",
          nextRunAt: "2026-11-28T00:01:00Z",
          lastRunAt: null,
          lastRunStatus: null,
          lastRunThreadId: null,
          lastError: null,
          runCount: 0,
        } as unknown as ScheduledTask;
        const ordinaryTask = {
          ...savedTask,
          id: ScheduledTaskId.make("task:ordinary"),
          title: "Ordinary",
          capExemption: null,
          routingConstraints: null,
        } as unknown as ScheduledTask;
        const scheduleDeps = Layer.mergeAll(
          NodeServices.layer,
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([codexProvider]),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([codexInstanceId]),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadEventSequence: () => Effect.succeed(0),
            getThreadRecords: () => Effect.succeed(parentProjection()),
            getThreadShell: () => Effect.succeed(null),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeedSome(projectRecord),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({
            runStatus: () => Effect.succeed("running" as const),
          }),
          Layer.mock(CommandRunner.CommandRunner)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            upsert: (upsertInput: ScheduledTaskUpsertInput) => {
              savedCapExemptions.push(upsertInput.capExemption);
              savedRoutingConstraints.push(upsertInput.routingConstraints);
              return Effect.succeed({ task: savedTask, created: true });
            },
            list: () => Effect.succeed({ tasks: [savedTask, ordinaryTask] }),
            recentRunCounts: () => Effect.succeed(new Map()),
            memoryStarvation: Effect.succeed(null),
            liveRuns: () => Effect.succeed(0),
          }),
        );
        const listedScheduled = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* service.scheduleTask(scope, {
            title: "Fix broken main",
            prompt: "Repair main",
            schedule: { type: "interval", everyMs: 60_000 },
            capExemption: "broken_main",
            routingConstraints: savedRouting,
          });
          yield* service.updateScheduledTask(scope, {
            scheduledTaskId: savedTask.id,
            title: "Fix broken main (renamed)",
          });
          yield* service.updateScheduledTask(scope, {
            scheduledTaskId: savedTask.id,
            routingConstraints: null,
          });
          return yield* service.listScheduledTasks(scope, {});
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(scheduleDeps))));
        assert.deepEqual(savedCapExemptions, ["broken_main", undefined, undefined]);
        assert.deepEqual(savedRoutingConstraints, [savedRouting, undefined, null]);
        assert.deepEqual(
          listedScheduled.tasks.map((task) => ({
            scheduledTaskId: task.scheduledTaskId,
            capExemption: task.capExemption,
            routingConstraints: task.routingConstraints,
          })),
          [
            {
              scheduledTaskId: savedTask.id,
              capExemption: "broken_main",
              routingConstraints: savedRouting,
            },
            {
              scheduledTaskId: ordinaryTask.id,
              capExemption: null,
              routingConstraints: undefined,
            },
          ],
        );

        // User chats stay exempt at 4/4, and role-tagged threads (thread.create & delegated_task.request)
        // persist their tags and are excluded from MachinePlacement.readLocalCapacity repo counts.
        const userThreadId = ThreadId.make("thread:user-exempt");
        const remoteResearchThreadId = ThreadId.make("thread:remote-research");
        const adapter = {
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () => Effect.die("Runs here never reach a provider"),
        } as ProviderAdapter.ProviderAdapterV2["Service"];
        const orchestratorLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "repo-cap-user-exempt" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
        ).pipe(
          Layer.provideMerge(
            RepoConcurrencyAdmission.layerTest(() =>
              Effect.succeed({
                allowed: false,
                activeCount: 4,
                requestedCount: 1,
                limit: 4,
                repoKey: "github.com/pingdotgg/t3code",
                breakdown: [{ environmentId: "local", label: "local", count: 4 }],
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("user-exempt:create"),
            threadId: userThreadId,
            projectId,
            title: "User chat at 4/4",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: "/workspace/codeship",
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("user-exempt:message-dispatch"),
            threadId: userThreadId,
            messageId: MessageId.make("msg:user-exempt:1"),
            text: "Coordinate design",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const parentBeforeDelegate = yield* orchestrator.getThreadProjection(userThreadId);
          const activeParentRun = parentBeforeDelegate.runs[0]!;

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("remote-research:create"),
            threadId: remoteResearchThreadId,
            projectId,
            title: "Remote research delegate",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: "/workspace/codeship",
            createdBy: "agent",
            creationSource: "mcp",
            tags: ["research"],
          });
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("local-design:request"),
            parentThreadId: userThreadId,
            parentRunId: activeParentRun.id,
            parentNodeId: activeParentRun.rootNodeId!,
            task: "Design the architecture",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
            tags: ["design"],
          });

          const userProjection = yield* orchestrator.getThreadProjection(userThreadId);
          assert.equal(userProjection.thread.id, userThreadId);
          assert.equal(userProjection.thread.createdBy, "user");
          const localDesignThreadId = userProjection.subagents[0]?.childThreadId;
          assert.isNotNull(localDesignThreadId);
          const researchThread = yield* projections.getThread(remoteResearchThreadId);
          const designThread = yield* projections.getThread(localDesignThreadId!);
          assert.deepEqual(researchThread.tags, ["research"]);
          assert.deepEqual(designThread.tags, ["design"]);

          // When all three threads are active, only the untagged implementation thread counts.
          const capacity = yield* MachinePlacement.readLocalCapacity({
            hostResources: Option.some({
              read: Effect.succeed({
                sampledAt: 1_000,
                cpuUtilization: 0.1,
                cpuCount: 8,
                availableMemoryBytes: 24 * 1024 ** 3,
                totalMemoryBytes: 32 * 1024 ** 3,
                loadAverage: [1, 1, 1] as const,
              }),
            }),
            memoryAdmission: {
              shortage: Effect.succeed(null),
              admit: () => Effect.succeed(null),
              admitManual: () => Effect.succeed(null),
            } as unknown as MemoryAdmission.MemoryAdmission["Service"],
            projections: Option.some({
              ...projections,
              getActiveTurnWorkspaces: () =>
                Effect.succeed([
                  { threadId: userThreadId, projectId, worktreePath: null },
                  { threadId: remoteResearchThreadId, projectId, worktreePath: null },
                  { threadId: localDesignThreadId!, projectId, worktreePath: null },
                ]),
              getOpenCommandTasks: Effect.succeed([]),
            }),
            projects: {
              getWithRepositoryIdentity: (id: ProjectId) =>
                Effect.succeed(id === projectId ? Option.some(projectRecord) : Option.none()),
            } as unknown as ProjectService.ProjectService["Service"],
          }).pipe(
            Effect.provideService(HostProcess.Platform, "linux" as NodeJS.Platform),
            withIsolatedMachineChecks,
          );
          assert.equal(
            RepoConcurrencyAdmission.maxRepoCountForKeys(
              capacity.activeImplementationThreadsByRepo,
              ["github.com/pingdotgg/t3code", "github.com/gigazoro/codeship"],
            ),
            1,
          );
        }).pipe(Effect.provide(orchestratorLayer));
      }),
  );
});
