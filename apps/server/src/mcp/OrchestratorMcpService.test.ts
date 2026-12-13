import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  GitCommandError,
  isLiveSubagentShell,
  MessageId,
  NodeId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  OrchestratorMcpTarget,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestratorMcpCapabilitiesResult,
  type Project,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  type ServerProvider,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import {
  OrchestratorProjectionError,
  OrchestratorThreadAboveModeLimitError,
} from "../orchestration-v2/Orchestrator.ts";
import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import { buildUnavailableProviderSnapshot } from "../provider/unavailableProviderSnapshot.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { resolveRuntimeMode } from "./delegatedTaskModes.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import {
  makeAppOwnedTask,
  makeChildProjection,
  makeClientScope,
  makeOrchestratorMcpHarness,
  makeParentProjection,
  makeProviderSnapshot,
  makeRealOrchestratorMcpHarness,
  makeScheduledTaskFixture,
  makeThreadScope,
  seedParentThread,
  serviceLayer,
} from "./mcpTestHarness.ts";

const decodeTarget = Schema.decodeUnknownEffect(OrchestratorMcpTarget);

const subagentDispatchReceipt = (task: unknown) =>
  ({
    sequence: 1,
    storedEvents: [
      { sequence: 1, commandId: null, event: { type: "subagent.updated", payload: task } },
    ],
  }) as never;

const makeIdleAdapter = (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  reason = "These tests exercise committed commands before provider execution.",
): ProviderAdapter.ProviderAdapterV2["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die(reason),
});

const modelEntry = (slug: string, extra: Partial<ServerProvider["models"][number]> = {}) => ({
  slug,
  name: slug,
  isCustom: false,
  capabilities: null,
  ...extra,
});

const taskIds = (tag: string) => {
  const parentThreadId = ThreadId.make(`thread:mcp-${tag}-parent`);
  return {
    parentThreadId,
    childThreadId: ThreadId.make(`thread:mcp-${tag}-child`),
    taskId: NodeId.make(`node:mcp-${tag}-task`),
    scope: makeThreadScope(parentThreadId, {
      environmentId: EnvironmentId.make(`environment:mcp-${tag}`),
      requestNamespace: `provider-session:mcp-${tag}`,
    }),
  };
};

describe("OrchestratorMcpService", () => {
  it.effect("retries terminal acknowledgement with a fresh command id", () =>
    Effect.gen(function* () {
      const { parentThreadId, childThreadId, taskId, scope } = taskIds("ack");
      const childRunId = RunId.make("run:mcp-ack-child");
      const resultTransferId = ContextTransferId.make("transfer:mcp-ack-result");
      const acknowledgementCommandIds = yield* Ref.make<ReadonlyArray<string>>([]);
      const acknowledgementAttempts = yield* Ref.make(0);
      const task = makeAppOwnedTask({
        id: taskId,
        threadId: parentThreadId,
        childThreadId,
        title: "Merge",
        model: "gpt-5.6-terra",
        status: "completed",
        result: "terminal result",
      });
      const parentProjection = makeParentProjection(parentThreadId, { subagents: [task] });
      const childProjection = makeChildProjection(childThreadId, {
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
      });
      let hasNestedWork = true;
      let settleAfterTaskRead = false;
      const harness = makeOrchestratorMcpHarness({
        threads: {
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
                    subagents: parentProjection.subagents.map((entry) => ({
                      ...entry,
                      result: null,
                      status: "running" as const,
                    })),
                  }
                : parentProjection;
              if (settleAfterTaskRead) {
                settleAfterTaskRead = false;
                hasNestedWork = false;
              }
              return snapshot;
            }),
          findAppOwnedTaskThreadId: () => Effect.succeed(null),
          dispatch: (command) =>
            Ref.update(acknowledgementCommandIds, (ids) => [
              ...ids,
              String(command.commandId),
            ]).pipe(
              Effect.andThen(Ref.updateAndGet(acknowledgementAttempts, (count) => count + 1)),
              Effect.flatMap((attempt) =>
                attempt === 1
                  ? Effect.fail(new Error("simulated acknowledgement failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
        },
      });
      const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(harness),
      );
      assert.include(yield* service.taskStatus(scope, taskId), {
        status: "running",
        workState: "waiting_for_children",
        summary: null,
        resultContextTransferId: null,
      });
      assert.equal(yield* Ref.get(acknowledgementAttempts), 0);
      hasNestedWork = false;
      assert.equal(
        (yield* service.taskStatus(scope, taskId).pipe(Effect.flip)).code,
        "orchestration_error",
      );

      // Completion lands after task selection, before the remaining parent/child reads.
      hasNestedWork = true;
      settleAfterTaskRead = true;
      assert.include(yield* service.taskStatus(scope, taskId), {
        status: "completed",
        summary: "terminal result",
        latestTerminalRunId: childRunId,
        latestTerminalStatus: "completed",
        resultContextTransferId: resultTransferId,
      });
      const commandIds = yield* Ref.get(acknowledgementCommandIds);
      assert.equal(commandIds.length, 2);
      assert.notEqual(commandIds[0], commandIds[1]);

      const missing = yield* service
        .taskStatus(scope, NodeId.make("node:mcp-ack-missing"))
        .pipe(Effect.flip);
      assert.equal(missing.code, "task_not_found");
      assert.include(missing.message, "No delegated task with id node:mcp-ack-missing");
      assert.include(missing.message, `${taskId} (Merge)`);
    }),
  );

  it.effect("reports a restart-cut child as working until its continuation settles", () =>
    Effect.gen(function* () {
      const { parentThreadId, childThreadId, taskId, scope } = taskIds("restart");
      const cutRunId = RunId.make("run:mcp-restart-child");
      const continuationRunId = RunId.make("run:mcp-restart-continuation");
      const dispatched = yield* Ref.make(0);
      let awaitsRestart = true;
      let readFails = true;
      const parentProjection = makeParentProjection(parentThreadId, {
        subagents: [
          makeAppOwnedTask({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
          }),
        ],
      });
      const childProjection = makeChildProjection(childThreadId, {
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
      });
      let childRuns = childProjection.runs;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(
          makeOrchestratorMcpHarness({
            threads: {
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parentProjection
                    : { ...childProjection, runs: childRuns },
                ),
              delegatedTaskResultPending: () =>
                readFails
                  ? Effect.fail(new OrchestratorProjectionError({ threadId: childThreadId }))
                  : Effect.succeed(awaitsRestart),
              dispatch: () =>
                Ref.update(dispatched, (count) => count + 1).pipe(Effect.as({} as never)),
            },
          }),
        ),
      );
      assert.equal(
        (yield* service.taskStatus(scope, taskId).pipe(Effect.flip)).code,
        "orchestration_error",
      );
      assert.equal(yield* Ref.get(dispatched), 0);
      readFails = false;
      assert.include(yield* service.taskStatus(scope, taskId), {
        status: "running",
        workState: "working",
        summary: null,
        latestTerminalRunId: null,
        latestTerminalStatus: null,
      });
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
      assert.include(yield* service.taskStatus(scope, taskId), {
        status: "running",
        latestTerminalRunId: null,
        latestTerminalStatus: null,
      });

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
      assert.include(yield* service.taskStatus(scope, taskId), {
        status: "cancelled",
        latestTerminalRunId: continuationRunId,
        latestTerminalStatus: "cancelled",
      });
      assert.equal(yield* Ref.get(dispatched), 1);

      // A continuation cancelled before it started leaves the cut run as the result.
      childRuns = [
        ...childProjection.runs,
        { ...continuationRun, status: "cancelled", startedAt: null },
      ];
      assert.include(yield* service.taskStatus(scope, taskId), {
        latestTerminalRunId: cutRunId,
        latestTerminalStatus: "cancelled",
      });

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
      assert.include(yield* service.taskStatus(scope, taskId), {
        latestTerminalRunId: null,
        latestTerminalStatus: null,
      });
    }),
  );

  it.effect("takes a silent run's report only from the same task's earlier runs", () =>
    Effect.gen(function* () {
      const { parentThreadId, childThreadId, scope } = taskIds("report");
      const taskA = NodeId.make("node:mcp-report-task-a");
      const taskB = NodeId.make("node:mcp-report-task-b");
      const silent = "Child task completed without an assistant result.";
      const parentProjection = makeParentProjection(parentThreadId, {
        subagents: [taskA, taskB].map((id) =>
          makeAppOwnedTask({
            id,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
            completionDelivery: null,
          }),
        ),
      });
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
      // The double ignores run filters, so every report is loaded whichever runs are asked for.
      const childProjection = () =>
        makeChildProjection(childThreadId, {
          thread: { title: "Child task" },
          runs,
          messages: reports.map(([ordinal, text]) => ({
            id: MessageId.make(`message:mcp-report-${ordinal}`),
            runId: runs[ordinal - 1]!.id,
            role: "assistant",
            text,
            createdAt: runs[ordinal - 1]!.completedAt,
            updatedAt: runs[ordinal - 1]!.completedAt,
          })),
        });
      const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(
          makeOrchestratorMcpHarness({
            threads: {
              getThreadRecords: (threadId) =>
                Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection()),
              dispatch: () => Effect.succeed({} as never),
            },
          }),
        ),
      );
      // Task A reported, then a run queued behind the report ended without text.
      reports = [[1, "REPORT-A"]];
      assert.include(yield* service.taskStatus(scope, taskA), {
        status: "completed",
        summary: "REPORT-A",
        latestTerminalRunId: runs[2]!.id,
        latestTerminalSummary: silent,
      });
      assert.equal((yield* service.taskStatus(scope, taskB)).summary, silent);

      // A later task's report is not the result of a task that said nothing.
      reports = [[3, "REPORT-B"]];
      assert.include(yield* service.taskStatus(scope, taskA), {
        summary: silent,
        latestTerminalSummary: "REPORT-B",
      });
      assert.equal((yield* service.taskStatus(scope, taskB)).summary, "REPORT-B");
    }),
  );

  it.effect("tells the parent to end its turn only while its task still runs", () =>
    Effect.gen(function* () {
      const { parentThreadId, childThreadId, taskId, scope } = taskIds("next");
      let finished = false;
      let firstRun = false;
      let pendingRequest: "live" | "message" | null = null;
      const parentProjection = () =>
        makeParentProjection(parentThreadId, {
          subagents: [
            makeAppOwnedTask({
              id: taskId,
              threadId: parentThreadId,
              childThreadId,
              model: "gpt-5.6-terra",
              status: finished ? "completed" : "running",
              result: finished ? "done" : null,
            }),
          ],
        });
      const childRun = () => ({
        id: RunId.make("run:mcp-next-child"),
        ordinal: 1,
        status: finished && !firstRun ? ("completed" as const) : ("running" as const),
        // A task's first run is untagged; the child's fork node names the task.
        ...(firstRun ? {} : { delegatedTaskId: taskId }),
      });
      const childProjection = () =>
        makeChildProjection(childThreadId, {
          thread: { title: "Child task", forkedFrom: { type: "node", nodeId: taskId } },
          runs: [childRun()],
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
        });
      const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(
          makeOrchestratorMcpHarness({
            threads: {
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId ? parentProjection() : childProjection(),
                ),
              getProjectThreadRecords: () => Effect.succeed(childProjection()),
              waitForThread: () =>
                Effect.succeed({
                  threadId: childThreadId,
                  run: childRun() as unknown as OrchestrationV2ThreadProjection["runs"][number],
                  timedOut: !finished || firstRun,
                }),
              dispatch: () => Effect.succeed({} as never),
            },
          }),
        ),
      );
      assert.include(yield* service.taskStatus(scope, taskId), {
        status: "running",
        next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
      });
      assert.include(yield* service.waitForThread(scope, { threadId: childThreadId }), {
        timedOut: true,
        next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
      });

      // A child waiting on a question or approval needs an answer, not a wake.
      pendingRequest = "live";
      const asking = yield* service.waitForThread(scope, { threadId: childThreadId });
      assert.isTrue(asking.timedOut);
      assert.notProperty(asking, "next");

      // A question answered by message does not stop the child.
      pendingRequest = "message";
      assert.equal(
        (yield* service.waitForThread(scope, { threadId: childThreadId })).next,
        ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
      );
      pendingRequest = null;

      firstRun = true;
      assert.equal(
        (yield* service.waitForThread(scope, { threadId: childThreadId })).next,
        ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
      );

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
    }),
  );

  it.effect.each(["no runs", "a finished run"] as const)(
    "cancels an orphaned follow-up through its parent when the child has %s",
    (childState) =>
      Effect.gen(function* () {
        const { parentThreadId, childThreadId, taskId, scope } = taskIds("orphan");
        const parentRunId = RunId.make("run:mcp-orphan-parent");
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const status = yield* Ref.make("running");
        // A finished run whose binding to the follow-up was lost.
        const childProjection = makeChildProjection(childThreadId, {
          runs:
            childState === "no runs"
              ? []
              : [{ id: RunId.make("run:mcp-orphan-child"), ordinal: 1, status: "completed" }],
        });
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            makeOrchestratorMcpHarness({
              threads: {
                getThreadRecords: (threadId) =>
                  threadId === parentThreadId
                    ? Effect.map(Ref.get(status), (taskStatus) =>
                        makeParentProjection(parentThreadId, {
                          subagents: [
                            makeAppOwnedTask({
                              id: taskId,
                              threadId: parentThreadId,
                              runId: parentRunId,
                              childThreadId,
                              model: "gpt-5.6-terra",
                              status: taskStatus,
                            }),
                          ],
                        }),
                      )
                    : Effect.succeed(childProjection),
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
              },
            }),
          ),
        );
        assert.deepEqual(
          yield* service.cancelTask(scope, { taskId, clientRequestId: "cancel-orphan-task" }),
          { taskId, status: "cancelled" },
        );
        const commands = yield* Ref.get(dispatched);
        // A child whose run finished can still run another turn's work, so it is stopped too.
        assert.deepEqual(
          commands.flatMap((c) => (c.type === "thread.stop" ? [c.threadId] : [])),
          childState === "a finished run" ? [childThreadId] : [],
        );
        const stop = commands.find((command) => command.type === "subagent.stop");
        if (stop?.type !== "subagent.stop") return;
        assert.deepEqual(
          { threadId: stop.threadId, runId: stop.runId, subagentId: stop.subagentId },
          { threadId: parentThreadId, runId: parentRunId, subagentId: taskId },
        );
      }),
  );

  const runCancelWithDisposalFailure = Effect.fn("OrchestratorMcpServiceTest.cancelDisposal")(
    function* (parentThreadOverrides: Record<string, unknown>, clientRequestId: string) {
      const { parentThreadId, childThreadId, taskId, scope } = taskIds("cancel-dispose-failed");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = makeParentProjection(parentThreadId, {
        thread: parentThreadOverrides,
        subagents: [
          makeAppOwnedTask({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
          }),
        ],
      });
      const childProjection = makeChildProjection(childThreadId, {
        runs: [{ id: RunId.make("run:mcp-cancel-dispose-failed-child"), status: "running" }],
      });
      const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(
          makeOrchestratorMcpHarness({
            threads: {
              getThreadRecords: (threadId) =>
                Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
              dispatch: (command) =>
                Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                  Effect.andThen(
                    command.type === "delegated_task.completion-delivery.dispose"
                      ? Effect.fail(new Error("simulated disposal failure") as never)
                      : Effect.succeed({} as never),
                  ),
                ),
              cancelDelegatedTask: ({ command, stopDescendants }) =>
                stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
                  Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
                ),
            },
          }),
        ),
      );
      const outcome = yield* service
        .cancelTask(scope, { taskId, clientRequestId })
        .pipe(Effect.result);
      return { outcome, dispatched: yield* Ref.get(dispatched) };
    },
  );

  it.effect("returns cancel requested when post-stop disposal fails", () =>
    Effect.gen(function* () {
      const { outcome, dispatched } = yield* runCancelWithDisposalFailure(
        {},
        "cancel-dispose-failed-task",
      );
      assert.isTrue(Result.isSuccess(outcome));
      if (Result.isSuccess(outcome)) assert.equal(outcome.success.status, "cancel_requested");
      assert.deepEqual(
        dispatched.map((command) => (command as { type: string }).type),
        ["thread.stop", "delegated_task.completion-delivery.dispose"],
      );
    }),
  );

  it.effect("refuses to cancel a task whose child now runs above the parent's modes", () =>
    Effect.gen(function* () {
      const { outcome, dispatched } = yield* runCancelWithDisposalFailure(
        { runtimeMode: "approval-required", interactionMode: "plan" },
        "cancel-above-modes",
      );
      assert.isTrue(Result.isFailure(outcome));
      if (Result.isFailure(outcome)) {
        assert.equal(outcome.failure.code, "runtime_mode_escalation_denied");
      }
      assert.deepEqual(dispatched, []);
    }),
  );

  const cancelOverRaisedGrandchild = Effect.fn("OrchestratorMcpServiceTest.cancelGrandchild")(
    function* (child: {
      readonly deleted: boolean;
      readonly raisedDuringStop?: boolean;
      readonly stopParent?: boolean;
    }) {
      const { parentThreadId, childThreadId, taskId, scope } = taskIds("cancel-grandchild");
      const grandchildThreadId = ThreadId.make("thread:mcp-cancel-grandchild-grandchild");
      const settledThreadId = ThreadId.make("thread:mcp-cancel-grandchild-settled");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const stoppedBelow = yield* Ref.make(false);
      const subagentReads = yield* Ref.make<ReadonlyArray<ProjectionRecordFilter | undefined>>([]);
      const appOwnedTask = (
        id: string,
        threadId: ThreadId,
        childId: ThreadId,
        settled?: "settled",
      ) =>
        makeAppOwnedTask({
          id: NodeId.make(id),
          threadId,
          childThreadId: childId,
          model: "gpt-5.6-terra",
          status: settled === undefined ? "running" : "completed",
          result: settled === undefined ? null : "Done.",
          completionDelivery: { state: settled === undefined ? "pending" : "delivered" },
        });
      // Older tasks the parent and child dispatched and that have long settled.
      const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>([
        [
          parentThreadId,
          makeParentProjection(parentThreadId, {
            thread: { runtimeMode: "approval-required", interactionMode: "default" },
            subagents: [
              appOwnedTask(
                "node:mcp-cancel-grandchild-old",
                parentThreadId,
                settledThreadId,
                "settled",
              ),
              appOwnedTask(taskId, parentThreadId, childThreadId),
            ],
          }),
        ],
        [
          childThreadId,
          makeChildProjection(childThreadId, {
            runs: [{ id: RunId.make("run:mcp-cancel-grandchild-child"), status: "running" }],
            subagents: [
              appOwnedTask(
                "node:mcp-cancel-grandchild-done",
                childThreadId,
                settledThreadId,
                "settled",
              ),
              appOwnedTask("node:mcp-cancel-grandchild-below", childThreadId, grandchildThreadId),
            ],
          }),
        ],
        [settledThreadId, makeChildProjection(settledThreadId)],
        [grandchildThreadId, makeChildProjection(grandchildThreadId)],
      ]);
      const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(
          makeOrchestratorMcpHarness({
            threads: {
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
                  Effect.as({ storedEvents: [] } as never),
                ),
              cancelDelegatedTask: ({ command, stopDescendants }) =>
                stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
                  Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
                ),
              stopDelegatedTasks: Effect.fn("OrchestratorMcpServiceTest.stopDelegatedTasks")(
                function* () {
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
                },
              ),
            },
          }),
        ),
      );
      const error =
        child.stopParent === true
          ? yield* service
              .interruptThread(scope, {
                threadId: parentThreadId,
                stop: true,
                clientRequestId: "stop-grandchild-above-modes",
              })
              .pipe(Effect.flip)
          : yield* service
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
    },
  );

  it.effect("refuses to cancel a task when a task under it now runs above the parent's modes", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* cancelOverRaisedGrandchild({ deleted: false }), {
        code: "runtime_mode_escalation_denied",
        dispatched: [],
        stoppedBelow: false,
      });
    }),
  );

  it.effect("stops a thread's tasks within the caller's modes", () =>
    Effect.gen(function* () {
      const outcome = yield* cancelOverRaisedGrandchild({
        deleted: false,
        raisedDuringStop: true,
        stopParent: true,
      });
      assert.equal(outcome.code, "runtime_mode_escalation_denied");
      assert.isFalse(outcome.stoppedBelow);
      assert.deepInclude(outcome.dispatched[0], { type: "thread.stop", stopDelegatedTasks: false });
    }),
  );
});

describe("OrchestratorMcpService provider resolution", () => {
  const { parentThreadId, childThreadId, taskId, scope } = taskIds("providers");
  const parentRunId = RunId.make("run:mcp-providers-parent");
  const parentNodeId = NodeId.make("node:mcp-providers-root");
  const projectId = ProjectId.make("project:mcp-providers");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const antigravityInstanceId = ProviderInstanceId.make("antigravity");

  const parentProjection = (
    subagents: ReadonlyArray<unknown>,
    modelSelection: {
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
    } = { instanceId: codexInstanceId, model: "gpt-5.4" },
    threadOverrides: Record<string, unknown> = {},
  ): OrchestrationV2ThreadProjection =>
    makeParentProjection(parentThreadId, {
      thread: {
        projectId,
        title: "MCP parent",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        ...threadOverrides,
      },
      runs: [
        {
          id: parentRunId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: codexInstanceId,
          modelSelection,
        },
      ],
      subagents,
    });

  const childProjection = makeChildProjection(childThreadId);
  const codexProvider = makeProviderSnapshot({
    instanceId: codexInstanceId,
    driver: ProviderDriverKind.make("codex"),
    model: "gpt-5.4",
  });

  const makeDelegatingThreads = (options: {
    readonly task: unknown;
    readonly commands: Array<unknown>;
    readonly modelSelection?: Parameters<typeof parentProjection>[1];
    readonly threadOverrides?: Record<string, unknown>;
    readonly extra?: Partial<ThreadManagementService.ThreadManagementService["Service"]>;
  }): Partial<ThreadManagementService.ThreadManagementService["Service"]> => ({
    getThreadRecords: (threadId) =>
      Effect.succeed(
        threadId === parentThreadId
          ? parentProjection(
              options.commands.length > 0 ? [options.task] : [],
              options.modelSelection,
              options.threadOverrides,
            )
          : childProjection,
      ),
    dispatch: (command) =>
      Effect.sync(() => {
        options.commands.push(command);
        return subagentDispatchReceipt(options.task);
      }),
    ...options.extra,
  });

  it.effect.each([
    "parent completion",
    "nested child completion",
    "child run completion",
    "child question",
    "child approval",
    "Node fetch's 300 s idle timeout",
  ] as const)("a task wait still returns on %s", (wake) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const subscribed = yield* Deferred.make<void>();
      const nestedId = NodeId.make("node:mcp-wait-nested");
      const childRunId = RunId.make("run:mcp-wait-child");
      const childRootId = NodeId.make("node:mcp-wait-child-root");
      const eventThreadId = wake === "parent completion" ? parentThreadId : childThreadId;
      const eventType =
        wake === "child run completion"
          ? "run.updated"
          : wake === "child question" || wake === "child approval"
            ? "runtime-request.updated"
            : "subagent.updated";
      const terminal = wake.endsWith("completion");
      let ready = false;
      const task = () =>
        makeAppOwnedTask({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          providerInstanceId: codexInstanceId,
          childThreadId,
          status: ready && terminal ? "completed" : "running",
          result: ready && wake === "parent completion" ? "done" : null,
        });
      const child = () =>
        makeChildProjection(childThreadId, {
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
        });

      const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(
          makeOrchestratorMcpHarness({
            threads: {
              getThreadRecords: (threadId) =>
                Effect.sync(() =>
                  threadId === parentThreadId ? parentProjection([task()]) : child(),
                ),
              streamStoredEventsFrom: (input) =>
                input?.threadId === eventThreadId && input.eventType === eventType
                  ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                      Stream.drain,
                      Stream.concat(Stream.fromQueue(events)),
                    )
                  : Stream.never,
              dispatch: () => Effect.succeed(subagentDispatchReceipt(task())),
            },
            providers: [codexProvider],
            adapters: [codexInstanceId],
          }),
        ),
      );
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
        if (Option.isSome(result)) assert.include(result.value, { taskId, waitTimedOut: true });
        return;
      }
      ready = true;
      if (wake === "parent completion") {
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
          payload: { id: wake === "parent completion" ? taskId : nestedId },
        },
      } as unknown as OrchestrationV2StoredEvent);
      const result = yield* Fiber.join(waiting);
      assert.isFalse(result.waitTimedOut);
      if (terminal) {
        assert.equal(result.status, "completed");
        if (wake === "parent completion") assert.equal(result.summary, "done");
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
    }),
  );

  it.effect.each([
    { name: "default", timeoutMs: undefined, budgetMs: 30_000 },
    { name: "capped", timeoutMs: 3_600_000, budgetMs: 45_000 },
  ])("returns task and thread handles at the $name wait budget", (scenario) =>
    Effect.gen(function* () {
      const subscribed = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<void>();
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const threadWaitBudgets = yield* Ref.make<ReadonlyArray<number | undefined>>([]);
      const task = makeAppOwnedTask({
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        childThreadId,
      });
      const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(
          makeOrchestratorMcpHarness({
            threads: {
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId ? parentProjection([task]) : childProjection,
                ),
              getProjectThreadRecords: (input) =>
                Effect.succeed(
                  input.threadId === parentThreadId ? parentProjection([task]) : childProjection,
                ),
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
                  Effect.as(subagentDispatchReceipt(task)),
                ),
            },
            providers: [codexProvider],
            adapters: [codexInstanceId],
          }),
        ),
      );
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
      assert.include(yield* Fiber.join(waiting), {
        taskId,
        childThreadId,
        status: "running",
        waitTimedOut: true,
      });
      assert.include((yield* Ref.get(dispatched)).at(-1), {
        type: "delegated_task.wake-policy",
        completionWake: "always",
      });

      if (scenario.timeoutMs === undefined) {
        yield* service.waitForThread(scope, { threadId: parentThreadId });
        assert.deepEqual(yield* Ref.get(threadWaitBudgets), [scenario.budgetMs]);
      } else {
        for (const invalid of [scenario.timeoutMs, 0]) {
          const err = yield* service
            .waitForThread(scope, { threadId: parentThreadId, timeoutMs: invalid })
            .pipe(Effect.flip);
          assert.equal(err.code, "invalid_request");
          assert.include(err.message, "45000");
        }
        assert.deepEqual(yield* Ref.get(threadWaitBudgets), []);

        yield* service.waitForThread(scope, {
          threadId: parentThreadId,
          timeoutMs: scenario.budgetMs,
        });
        // Older linked peers still send 50 s slices and stay compatible.
        yield* service.waitForThread(
          makeClientScope("peer", {
            environmentId: scope.environmentId,
            label: "peer",
            access: "auto",
            linked: true,
          }),
          { threadId: parentThreadId, timeoutMs: 50_000 },
        );
        assert.deepEqual(yield* Ref.get(threadWaitBudgets), [scenario.budgetMs, scenario.budgetMs]);
      }
    }),
  );

  it.effect.each([{ name: "ten-minute default", timeoutMs: undefined, budgetMs: 600_000 }])(
    "keeps a secret request pending for its $name",
    (scenario) =>
      Effect.gen(function* () {
        const pending = yield* Deferred.make<void>();
        const returned = yield* Deferred.make<void>();
        const statuses = yield* Ref.make<ReadonlyArray<string>>([]);
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            makeOrchestratorMcpHarness({
              threads: {
                getThreadRecords: () => Effect.succeed({ ...parentProjection([]), turnItems: [] }),
                dispatch: (command) => {
                  if (command.type !== "secret_request.record") {
                    return Effect.die("Unexpected command");
                  }
                  return Ref.update(statuses, (values) => [...values, command.secretStatus]).pipe(
                    Effect.andThen(Deferred.succeed(pending, undefined)),
                    Effect.as({} as never),
                  );
                },
              },
            }),
          ),
        );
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
      const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(
          makeOrchestratorMcpHarness({
            threads: {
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
                if (command.type !== "secret_request.record") {
                  return Effect.die("Unexpected command");
                }
                return (
                  command.secretStatus === "pending"
                    ? Queue.offer(pending, {
                        commandId: command.commandId,
                        turnItemId: command.turnItemId,
                      })
                    : Effect.void
                ).pipe(Effect.as({} as never));
              },
            },
          }),
        ),
      );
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
    }),
  );

  it.effect(
    "advertises orchestration capability from registered adapters rather than a driver allowlist",
    () =>
      Effect.gen(function* () {
        const disabledAntigravityId = ProviderInstanceId.make("antigravity-alt");
        const disabledNoAdapterId = ProviderInstanceId.make("codex-without-adapter");
        const projectDisabledId = ProviderInstanceId.make("codex-project-off");
        const forkOnlyId = ProviderInstanceId.make("forkOnly");
        const snap = (id: string, driver: string, model: string, enabled?: boolean) =>
          makeProviderSnapshot({
            instanceId: ProviderInstanceId.make(id),
            driver: ProviderDriverKind.make(driver),
            model,
            ...(enabled === undefined ? {} : { enabled }),
          });
        let providers: ReadonlyArray<ServerProvider> = [
          codexProvider,
          snap("claudeAgent", "claudeAgent", "claude-sonnet-4-6"),
          snap("pi", "pi", "pi-model"),
          snap("acpRegistry", "acpRegistry", "acp-model"),
          snap("antigravity", "antigravity", "ant-model"),
          snap("antigravity-alt", "antigravity", "ant-model", false),
          snap("codex-without-adapter", "codex", "gpt-5.4", false),
          snap("codex-project-off", "codex", "gpt-5.4"),
          yield* buildUnavailableProviderSnapshot({
            driverKind: "forkOnly",
            instanceId: forkOnlyId,
            reason: "Driver 'forkOnly' is not registered in this build.",
            checkedAt: "2026-09-13T00:00:00.000Z",
          }),
        ];
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            makeOrchestratorMcpHarness({
              threads: { getThreadRecords: () => Effect.succeed(parentProjection([])) },
              settings: {
                providerInstances: {
                  [ProviderInstanceId.make("pi")]: {
                    driver: ProviderDriverKind.make("pi"),
                    enabled: true,
                  },
                  [ProviderInstanceId.make("acpRegistry")]: {
                    driver: ProviderDriverKind.make("acpRegistry"),
                    enabled: true,
                  },
                  [antigravityInstanceId]: {
                    driver: ProviderDriverKind.make("antigravity"),
                    enabled: true,
                  },
                  [projectDisabledId]: { driver: ProviderDriverKind.make("codex") },
                },
                projectSettingsOverrides: {
                  [projectId]: { providerInstances: { [projectDisabledId]: { enabled: false } } },
                },
              },
              providers: { getProviders: Effect.sync(() => providers) },
              adapters: [
                codexInstanceId,
                projectDisabledId,
                ProviderInstanceId.make("claudeAgent"),
                ProviderInstanceId.make("pi"),
                ProviderInstanceId.make("acpRegistry"),
                antigravityInstanceId,
                disabledAntigravityId,
              ],
            }),
          ),
        );
        const capabilities = yield* service.capabilities(scope);
        const byId = new Map(capabilities.providers.map((p) => [p.providerInstanceId, p]));
        for (const p of providers) {
          assert.deepEqual(
            byId.get(p.instanceId)?.models.map((m) => m.id),
            p.models.map((m) => m.slug),
          );
        }

        providers = providers.map((p) => ({
          ...p,
          models: [
            ...p.models,
            {
              slug: `${p.driver}/custom-model-after-refresh`,
              name: "Custom model",
              isCustom: true,
              capabilities: null,
            },
          ],
        }));
        const refreshed = yield* service.capabilities(scope);
        for (const p of providers) {
          assert.deepEqual(
            refreshed.providers
              .find((entry) => entry.providerInstanceId === p.instanceId)
              ?.models.map((m) => m.id),
            p.models.map((m) => m.slug),
          );
        }

        for (const id of [
          codexInstanceId,
          ProviderInstanceId.make("claudeAgent"),
          ProviderInstanceId.make("pi"),
          ProviderInstanceId.make("acpRegistry"),
          antigravityInstanceId,
        ]) {
          assert.deepInclude(byId.get(id), {
            canRunChildTask: true,
            canRunCrossProviderChildTask: true,
            constraints: [],
          });
        }
        for (const [id, constraints, cross] of [
          [disabledAntigravityId, ["Provider instance is disabled."], false],
          [projectDisabledId, ["Provider instance is disabled."], undefined],
          [
            disabledNoAdapterId,
            ["No V2 provider adapter is registered.", "Provider instance is disabled."],
            false,
          ],
          [
            forkOnlyId,
            [
              "No V2 provider adapter is registered.",
              "Driver 'forkOnly' is not registered in this build.",
              "Provider instance is disabled.",
            ],
            false,
          ],
        ] as const) {
          const entry = byId.get(id);
          assert.isDefined(entry);
          assert.isFalse(entry!.canRunChildTask);
          if (cross !== undefined) assert.equal(entry!.canRunCrossProviderChildTask, cross);
          assert.deepEqual(entry!.constraints, constraints);
        }
      }),
  );

  describe("listed models", () => {
    const opencodeInstanceId = ProviderInstanceId.make("opencode");
    const opencodeSlugs = Array.from(
      { length: 12 },
      (_, index) => `oc/m${String(index + 1).padStart(2, "0")}`,
    );
    const catalog: ReadonlyArray<ServerProvider> = [
      makeProviderSnapshot({
        instanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        models: [
          modelEntry("gpt-6", {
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
          modelEntry("gpt-5", { name: "Code Legacy", isLegacy: true }),
          modelEntry("gpt-4", { isLegacy: true }),
          modelEntry("gpt-3", { name: "GPT-3", isLegacy: true }),
          modelEntry("my-alpha", { isCustom: true }),
        ],
      }),
      makeProviderSnapshot({
        instanceId: opencodeInstanceId,
        driver: ProviderDriverKind.make("opencode"),
        models: [
          ...opencodeSlugs.map((slug) =>
            modelEntry(slug, {
              isLegacy: slug === "oc/m03",
              ...(slug === "oc/m10" ? { aliases: ["oc/m10-previous"] } : {}),
            }),
          ),
          modelEntry("oc-custom", { isCustom: true }),
        ],
      }),
    ];

    const capabilitiesWith = (search?: string, providers = catalog) =>
      OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.flatMap((service) =>
          service.capabilities(scope, search === undefined ? {} : { search }),
        ),
        Effect.provide(
          makeOrchestratorMcpHarness({
            threads: {
              getThreadRecords: () =>
                Effect.succeed(
                  parentProjection([], { instanceId: codexInstanceId, model: "gpt-3" }),
                ),
            },
            settings: {
              favorites: [
                { provider: codexInstanceId, model: "gpt-4" },
                { provider: opencodeInstanceId, model: "oc/m10-previous" },
              ],
              providerModelPreferences: {
                [opencodeInstanceId]: { hiddenModels: ["oc/m02"], modelOrder: ["oc/m12"] },
              },
            },
            providers,
            adapters: [codexInstanceId, opencodeInstanceId],
          }),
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
        assert.deepEqual(listing(yield* capabilitiesWith("oc/m"))[1], {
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
        for (const search of ["code", "codex code", "  CODE  ", "codex gpt 5"]) {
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
      }),
    );

    it.effect("search matches accents written precomposed or with combining marks", () =>
      Effect.gen(function* () {
        // The name is decomposed (NFD); searches arrive in either form, or as an unaccented prefix.
        const [codex, opencode] = catalog;
        const providers = [
          { ...codex!, models: [...codex!.models, modelEntry("gpt-7", { name: "Cafe\u0301" })] },
          opencode!,
        ];
        for (const search of ["cafe", "caf\u00e9", "CAFE\u0301"]) {
          assert.deepEqual(listing(yield* capabilitiesWith(search, providers))[0], {
            id: codexInstanceId,
            models: ["gpt-7"],
            omitted: 0,
          });
        }
      }),
    );

    it.effect("describes models by id, distinct label, and option values", () =>
      Effect.gen(function* () {
        const codex = (yield* capabilitiesWith()).providers[0];
        assert.deepEqual(codex?.models.slice(0, 4), [
          {
            id: "gpt-6",
            label: "Sol",
            options: [
              { id: "effort", values: ["low", "high"], default: "high" },
              { id: "fastMode", values: [false, true] },
              { id: "agent", values: ["build"], default: "build" },
            ],
          },
          { id: "gpt-4", favorite: true },
          { id: "gpt-3" },
          { id: "my-alpha" },
        ]);
      }),
    );
  });

  it.effect.each(["already advertised", "newly advertised", "still unavailable"] as const)(
    "rechecks a delegated model that is %s",
    (availability) =>
      Effect.gen(function* () {
        const museInstanceId = ProviderInstanceId.make("muse");
        const model = "muse-wonder-1.0";
        const provider = (advertisedModel: string) =>
          makeProviderSnapshot({
            instanceId: museInstanceId,
            driver: ProviderDriverKind.make("muse"),
            model: advertisedModel,
          });
        const commands: Array<unknown> = [];
        const refreshedInstances: Array<ProviderInstanceId> = [];
        const task = makeAppOwnedTask({
          id: taskId,
          threadId: parentThreadId,
          childThreadId,
          providerInstanceId: museInstanceId,
          model,
        });
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            makeOrchestratorMcpHarness({
              threads: makeDelegatingThreads({ task, commands }),
              providers: {
                getProviders: Effect.succeed([
                  provider(availability === "already advertised" ? model : "muse-spark-1.3"),
                ]),
                refreshInstance: (instanceId) =>
                  Effect.sync(() => {
                    refreshedInstances.push(instanceId);
                    return [
                      provider(availability === "still unavailable" ? "muse-spark-1.3" : model),
                    ];
                  }),
              },
              adapters: [museInstanceId],
            }),
          ),
        );
        const delegation = service.delegateTask(scope, {
          task: "Review the change.",
          target: { providerInstanceId: museInstanceId, model },
          mode: "async",
          clientRequestId: availability,
        });
        if (availability === "still unavailable") {
          assert.equal((yield* delegation.pipe(Effect.flip)).code, "model_unavailable");
          assert.deepEqual(commands, []);
        } else {
          assert.equal((yield* delegation).model, model);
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
      }),
  );

  it.effect("re-probes a signed-out provider before reporting it unable to run a child task", () =>
    Effect.gen(function* () {
      const piInstanceId = ProviderInstanceId.make("pi");
      const pi = makeProviderSnapshot({
        instanceId: piInstanceId,
        driver: ProviderDriverKind.make("pi"),
        model: "pi-model",
      });
      let providers: ReadonlyArray<ServerProvider> = [
        codexProvider,
        { ...pi, status: "warning", auth: { status: "unauthenticated" } },
      ];
      const refreshedInstances: Array<ProviderInstanceId> = [];
      const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(
          makeOrchestratorMcpHarness({
            threads: { getThreadRecords: () => Effect.succeed(parentProjection([])) },
            settings: {
              providerInstances: {
                [piInstanceId]: { driver: ProviderDriverKind.make("pi"), enabled: true },
              },
            },
            providers: {
              getProviders: Effect.sync(() => providers),
              refreshInstance: (instanceId) =>
                Effect.sync(() => {
                  refreshedInstances.push(instanceId);
                  providers = [codexProvider, pi];
                  return providers;
                }),
            },
            adapters: [codexInstanceId, piInstanceId],
          }),
        ),
      );
      const entry = (yield* service.capabilities(scope)).providers.find(
        (provider) => provider.providerInstanceId === piInstanceId,
      );
      assert.equal(entry?.canRunChildTask, true);
      assert.deepEqual(refreshedInstances, [piInstanceId]);
    }),
  );

  // docs/user/multi-repo-projects.md: each repository branches from the thread's base branch.
  it.effect(
    "starts a worktree child of a multi-repository project from the parent task folder's branch",
    () =>
      Effect.gen(function* () {
        // The parent works in its task folder on its own branch; the project folder is not a repository.
        const workspaceRoot = "/work/several-repos";
        const commands: Array<unknown> = [];
        const task = makeAppOwnedTask({ id: taskId, threadId: parentThreadId, childThreadId });
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            makeOrchestratorMcpHarness({
              threads: makeDelegatingThreads({
                task,
                commands,
                threadOverrides: {
                  worktreePath: "/work/task-folders/parent/several-repos",
                  branch: "feature/parent",
                },
              }),
              providers: [codexProvider],
              adapters: [codexInstanceId],
              projects: {
                getById: () =>
                  Effect.succeedSome({ id: projectId, title: "parent", workspaceRoot } as never),
              },
              threadLaunch: {
                isNonGitProject: () => Effect.succeed(true),
                childWorktreeRepositories: () => Effect.succeed([{ path: `${workspaceRoot}/a` }]),
              },
              git: {
                resolveCommit: ({ cwd }) =>
                  Effect.fail(
                    new GitCommandError({
                      operation: "GitVcsDriver.resolveCommit",
                      command: "git rev-parse --verify HEAD^{commit}",
                      cwd,
                      detail:
                        "fatal: not a git repository (or any of the parent directories): .git",
                    }),
                  ),
              },
            }),
          ),
        );
        const result = yield* service
          .delegateTask(scope, {
            task: "Add a line to a/README.md.",
            isolation: "worktree",
            mode: "async",
            clientRequestId: "worktree-several-repos-parent-branch",
          })
          .pipe(Effect.result);
        assert.isTrue(
          Result.isSuccess(result),
          `worktree isolation was refused: ${Result.isFailure(result) ? result.failure.message : ""}`,
        );
        assert.deepInclude((commands[0] as { workspaceStrategy?: object }).workspaceStrategy, {
          baseRef: "feature/parent",
          repositories: [{ path: `${workspaceRoot}/a` }],
        });
      }),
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
        const task = makeAppOwnedTask({ id: taskId, threadId: parentThreadId, childThreadId });
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            makeOrchestratorMcpHarness({
              threads: makeDelegatingThreads({
                task,
                commands,
                threadOverrides: { worktreePath: null, branch: "release" },
              }),
              providers: [codexProvider],
              adapters: [codexInstanceId],
              projects: {
                getById: () =>
                  Effect.succeedSome({ id: projectId, title: "parent", workspaceRoot } as never),
              },
              threadLaunch: { isNonGitProject: () => Effect.succeed(false) },
              gitLayer: Layer.succeed(GitVcsDriver.GitVcsDriver, git),
            }),
          ),
        );
        yield* service.delegateTask(scope, {
          task: "Change a and b together.",
          isolation: "worktree",
          mode: "async",
          clientRequestId: "worktree-parent-branch",
        });
        assert.include(
          JSON.stringify((commands[0] as { workspaceStrategy?: unknown }).workspaceStrategy),
          "release",
          "the child's workspace names only the parent's commit, so other repositories fall back to their default branch",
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
      ),
  );

  it.effect("driver-only delegation skips an instance the project turned off", () =>
    Effect.gen(function* () {
      const altInstanceId = ProviderInstanceId.make("codex-alt");
      const commands: Array<unknown> = [];
      const task = makeAppOwnedTask({
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        providerInstanceId: altInstanceId,
        childThreadId,
        prompt: "Summarize the diff.",
      });
      const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(
          makeOrchestratorMcpHarness({
            threads: makeDelegatingThreads({
              task,
              commands,
              extra: {
                isProviderInstanceEnabledForProject: ({ instanceId }) =>
                  Effect.succeed(instanceId !== codexInstanceId),
                assertProviderInstanceEnabled: ({ projectId: pid, instanceId }) =>
                  instanceId === codexInstanceId
                    ? Effect.fail(
                        new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                          projectId: pid,
                          instanceId,
                        }),
                      )
                    : Effect.void,
              },
            }),
            providers: [
              codexProvider,
              makeProviderSnapshot({
                instanceId: altInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ],
            adapters: [codexInstanceId, altInstanceId],
          }),
        ),
      );
      const result = yield* service.delegateTask(scope, {
        task: "Summarize the diff.",
        target: { driverKind: ProviderDriverKind.make("codex") },
        mode: "async",
        clientRequestId: "delegate-driver-skip-disabled-1",
      });
      assert.equal(result.status, "running");
      assert.equal(commands.length, 1);
      assert.equal(
        (commands[0] as { modelSelection: { instanceId: string } }).modelSelection.instanceId,
        altInstanceId,
      );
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
        const task = makeAppOwnedTask({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          childThreadId,
          prompt: "Summarize the diff.",
        });
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            makeOrchestratorMcpHarness({
              threads: {
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId ? parentProjection([]) : childProjection,
                  ),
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
              },
              threadLaunch: {
                prepareRun: (input) =>
                  input.runId === childRunId ? Deferred.succeed(prepared, undefined) : Effect.void,
              },
              providers: [codexProvider],
              adapters: [codexInstanceId],
            }),
          ),
        );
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
      }),
  );

  it.effect.each([
    { name: "parent instance", parentEnabled: true, model: "gpt-5.4" },
    { name: "alternate instance", parentEnabled: false, model: "gpt-5.5" },
  ])(
    "replays accepted creation on the $name without authorizing new disabled work",
    ({ parentEnabled, model }) =>
      Effect.gen(function* () {
        const altInstanceId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const cwd = yield* checkpointWorkspace("mcp-create-retry");
        const layerTest = makeRealOrchestratorMcpHarness({
          name: "mcp-create-retry",
          runtimePolicyOverride: { cwd },
          adapters: [
            makeIdleAdapter(codexInstanceId, driver),
            makeIdleAdapter(altInstanceId, driver),
          ],
          providers: [
            codexProvider,
            makeProviderSnapshot({ instanceId: altInstanceId, driver, model: "gpt-5.5" }),
          ],
          settings: {
            providerInstances: {
              [codexInstanceId]: { driver: "codex", enabled: true },
              [altInstanceId]: { driver: "codex", enabled: true },
            },
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: { [codexInstanceId]: { enabled: parentEnabled } },
              },
            },
          },
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* seedParentThread({
            threadId: parentThreadId,
            projectId,
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "approval-required",
            worktreePath: cwd,
            initialPrompt: "Create a thread.",
          });
          const request = {
            threads: [{ target: { driverKind: driver, model } }],
            clientRequestId: "create-retry",
          };
          const first = yield* service.createThreads(scope, request);
          const child = first.threads[0]!;
          const selection = parentEnabled
            ? { instanceId: codexInstanceId, model: "gpt-5.4" }
            : { instanceId: altInstanceId, model: "gpt-5.5" };
          assert.equal(first.threads.length, 1);
          assert.include(child, {
            providerInstanceId: selection.instanceId,
            model: selection.model,
          });
          assert.deepEqual(yield* service.createThreads(scope, request), first);

          // The creation receipt exists, but this prompt has not been accepted yet.
          const withPrompt = {
            ...request,
            threads: [{ ...request.threads[0]!, prompt: "Start work." }],
          };
          const started = yield* service.createThreads(scope, withPrompt);
          assert.equal(started.threads[0]?.threadId, child.threadId);
          const before = yield* orchestrator.getThreadProjection(child.threadId);
          assert.deepEqual(before.runs[0]?.modelSelection, selection);
          assert.equal(before.messages.length, 1);
          const empty = yield* service.createThreads(scope, {
            ...request,
            clientRequestId: "empty",
          });
          const raisedId = (yield* service.createThreads(scope, {
            ...request,
            clientRequestId: "raised",
          })).threads[0]!.threadId;
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("raise-created-thread"),
            threadId: raisedId,
            runtimeMode: "full-access",
          });
          assert.equal(
            (yield* service
              .createThreads(scope, { ...withPrompt, clientRequestId: "raised" })
              .pipe(Effect.flip)).code,
            "runtime_mode_escalation_denied",
          );
          assert.equal((yield* orchestrator.getThreadProjection(raisedId)).runs.length, 0);

          const emojiAtLimit = yield* service.createThreads(scope, {
            threads: [{ ...request.threads[0]!, prompt: `${"a".repeat(76)}😀 and more work.` }],
            clientRequestId: "emoji-title",
          });
          const titled = yield* orchestrator.getThreadProjection(emojiAtLimit.threads[0]!.threadId);
          assert.equal(titled.thread.title, `${"a".repeat(76)}...`);
          // One commit holds a prompted thread and its run, so no client sees it idle between.
          const promptedCommits = yield* orchestrator
            .streamStoredEventsFrom({ threadId: titled.thread.id })
            .pipe(
              Stream.filter(
                ({ event }) => event.type === "thread.created" || event.type === "run.created",
              ),
              Stream.take(2),
              Stream.runCollect,
            );
          assert.equal(promptedCommits[0]?.commandId, promptedCommits[1]?.commandId);

          const titleCases: ReadonlyArray<readonly [string, string, string?]> = [
            [
              "Review the auth flow\n\nPay special attention to token renewal.",
              "Review the auth flow",
            ],
            [
              "Review the auth flow\rPay special attention to token renewal.",
              "Review the auth flow",
            ],
            [
              "Review the auth flow\u2028Pay special attention to token renewal.",
              "Review the auth flow",
            ],
            [`\n\n  ${"a".repeat(80)}  \nmore`, "a".repeat(80)],
            // Segmenter splits the Myanmar vowel sign ာ off its letter, so the letter goes too.
            [`${"a".repeat(76)}\u1000\u102c and more work.`, `${"a".repeat(76)}...`],
            ["Review the auth flow\nmore", "Auth review", "Auth review"],
            ["Review the auth flow", "Auth review", "Auth review\nIgnore this"],
          ];
          for (const [index, [prompt, expected, title]] of titleCases.entries()) {
            const created = yield* service.createThreads(scope, {
              threads: [
                { ...request.threads[0]!, ...(title === undefined ? {} : { title }), prompt },
              ],
              clientRequestId: `first-line-title-${index}`,
            });
            assert.equal(
              (yield* orchestrator.getThreadProjection(created.threads[0]!.threadId)).thread.title,
              expected,
            );
          }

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

          assert.equal(
            (yield* service
              .createThreads(scope, { ...request, clientRequestId: "fresh" })
              .pipe(Effect.flip)).code,
            "provider_unavailable",
          );
          const promptError = yield* service
            .createThreads(scope, { ...withPrompt, clientRequestId: "empty" })
            .pipe(Effect.flip);
          assert.equal(promptError.code, "invalid_request");
          assert.include(promptError.message, "disabled");
          const untouched = yield* orchestrator.getThreadProjection(empty.threads[0]!.threadId);
          assert.equal(untouched.messages.length, 0);
          assert.equal(untouched.runs.length, 0);
        }).pipe(Effect.provide(layerTest));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect.each(["local", "remote"] as const)(
    "a blocking %s delegation cancelled mid-wait wakes its parent like an async task",
    (placement) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const options = [{ id: "reasoningEffort", value: "medium" }];
        const waiting = yield* Deferred.make<void>();
        const remoteChild = {
          environmentId: EnvironmentId.make("environment:mcp-providers-box"),
          threadId: ThreadId.make("thread:mcp-providers-on-the-box"),
          label: "Box",
        };
        const layerTest = makeRealOrchestratorMcpHarness({
          name: "mcp-wait-cancelled",
          adapters: [
            makeIdleAdapter(
              codexInstanceId,
              driver,
              "The child never starts: the effect worker is off.",
            ),
          ],
          providers: [codexProvider],
          settings: {
            providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
          },
          wrapThreads: (threads) => ({
            ...threads,
            streamStoredEventsFrom: (input) =>
              Stream.unwrap(
                Deferred.succeed(waiting, undefined).pipe(
                  Effect.as(threads.streamStoredEventsFrom(input)),
                ),
              ),
          }),
          // Records the task as the real delegation does once the linked environment launched it.
          makeRemoteDelegation: Layer.unwrap(
            Effect.map(Orchestrator.OrchestratorV2, (orchestrator) =>
              serviceLayer(RemoteDelegation.RemoteDelegation, {
                delegate: (_scope, input) =>
                  Effect.gen(function* () {
                    const run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
                    yield* orchestrator.dispatch({
                      type: "delegated_task.remote.request",
                      commandId: CommandId.make("command:remote-delegate:wait-cancelled"),
                      parentThreadId,
                      parentRunId: run.id,
                      parentNodeId: run.rootNodeId!,
                      task: input.task,
                      ...(input.title === undefined ? {} : { title: input.title }),
                      driver: ProviderDriverKind.make("remote"),
                      modelSelection: run.modelSelection,
                      remoteChild: { ...remoteChild, title: input.title ?? "MCP parent" },
                      completionWake: "settled_only",
                    });
                    return {
                      taskId: (yield* orchestrator.getThreadProjection(parentThreadId))
                        .subagents[0]!.id,
                    };
                  }).pipe(Effect.orDie),
                runStatus: () => Effect.succeed(null),
              }),
            ),
          ),
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* seedParentThread({
            threadId: parentThreadId,
            projectId,
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4", options },
            initialPrompt: "Delegate a review and wait for it.",
          });
          const call = yield* service
            .delegateTask(scope, {
              task: "Review the change.",
              title: "Review change\nIgnore this",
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
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (subagent) => subagent.origin === "app_owned",
          );
          assert.include(task, { status: "running", title: "Review change" });
          if (placement === "remote") assert.equal(task?.remoteChild?.title, "Review change");
          // Local and linked tasks both report the options they were launched with.
          assert.deepEqual((yield* service.taskStatus(scope, task!.id)).options, options);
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
        const task = makeAppOwnedTask({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          childThreadId,
          prompt: "Summarize the diff.",
        });
        const cases = [
          ["healthy-inherited", true, true, false, codexInstanceId, driver],
          [
            "unavailable-inherited-falls-back-to-healthy-peer",
            false,
            true,
            false,
            codexAltInstanceId,
            driver,
          ],
          ["no-available-peer", false, false, false, null, driver],
          ["cross-driver-no-available-candidate", false, false, false, null, claudeDriver],
          ["explicit-unavailable", false, true, true, null, driver],
          ["inherited-unavailable", false, true, false, null, driver],
          ["explicit-disabled-without-adapter", false, true, true, null, driver],
          ["explicit-healthy", true, true, true, codexAltInstanceId, driver],
        ] as const;

        for (const [
          name,
          inheritedEnabled,
          peerEnabled,
          explicit,
          selectedInstanceId,
          candidateDriver,
        ] of cases) {
          const commands: Array<unknown> = [];
          const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              makeOrchestratorMcpHarness({
                threads: makeDelegatingThreads({
                  task,
                  commands,
                  modelSelection: parentModelSelection,
                }),
                providers: [
                  makeProviderSnapshot({
                    instanceId: codexInstanceId,
                    driver,
                    model: "gpt-5.4",
                    enabled: inheritedEnabled,
                  }),
                  makeProviderSnapshot({
                    instanceId: codexAltInstanceId,
                    driver: candidateDriver,
                    model: "codex-alt-model",
                    enabled: peerEnabled,
                  }),
                ],
                adapters:
                  name === "explicit-disabled-without-adapter"
                    ? [codexAltInstanceId]
                    : [codexInstanceId, codexAltInstanceId],
              }),
            ),
          );
          const target =
            name === "inherited-unavailable"
              ? undefined
              : explicit
                ? ({ providerInstanceId: selectedInstanceId ?? codexInstanceId } as const)
                : ({ driverKind: candidateDriver } as const);
          if (selectedInstanceId === null) {
            const error = yield* service
              .delegateTask(scope, {
                task: "Summarize the diff.",
                target,
                mode: "async",
                clientRequestId: `delegate-select-${name}`,
              })
              .pipe(Effect.flip);
            assert.equal(error.code, "provider_unavailable", name);
            if (
              name === "explicit-unavailable" ||
              name === "inherited-unavailable" ||
              name === "explicit-disabled-without-adapter"
            ) {
              const expectedMessage =
                `Provider ${codexInstanceId} cannot run a child task: ` +
                (name === "explicit-disabled-without-adapter"
                  ? "No V2 provider adapter is registered. "
                  : "") +
                "Provider instance is disabled.";
              assert.equal(error.message, expectedMessage);
              const threadError = yield* service
                .createThreads(scope, {
                  threads: [{ prompt: "Summarize the diff.", target }],
                  clientRequestId: `disabled-threads-${name}`,
                })
                .pipe(Effect.flip);
              assert.include(threadError, {
                code: "provider_unavailable",
                message: expectedMessage,
              });
            }
            if (name === "cross-driver-no-available-candidate") {
              assert.include(error.message, "driver claudeAgent", name);
              const threadError = yield* service
                .createThreads(scope, {
                  threads: [{ prompt: "Summarize the diff.", target }],
                  clientRequestId: `delegate-threads-${name}`,
                })
                .pipe(Effect.flip);
              assert.equal(threadError.code, "provider_unavailable", `${name}-createThreads`);
              assert.include(threadError.message, "driver claudeAgent", `${name}-createThreads`);
            }
            assert.deepEqual(commands, [], name);
            continue;
          }
          assert.equal(
            (yield* service.delegateTask(scope, {
              task: "Summarize the diff.",
              target,
              mode: "async",
              clientRequestId: `delegate-select-${name}`,
            })).status,
            "running",
            name,
          );
          assert.equal(commands.length, 1, name);
          const request = commands[0] as {
            type: string;
            modelSelection: { instanceId: string; model: string };
          };
          assert.equal(request.type, "delegated_task.request", name);
          assert.equal(request.modelSelection.instanceId, selectedInstanceId, name);
          if (name === "healthy-inherited") {
            assert.deepEqual(request.modelSelection, parentModelSelection, name);
          } else {
            assert.equal(request.modelSelection.model, "codex-alt-model", name);
          }
        }
      }),
  );

  describe("scheduled tasks at modes above the caller's", () => {
    const scheduledProjectId = ProjectId.make("project:scheduled");
    const boundThreadId = ThreadId.make("thread:scheduled-bound");
    const task = (overrides: Partial<ScheduledTask> = {}) =>
      makeScheduledTaskFixture(scheduledProjectId, overrides);
    const supervisedClient = makeClientScope("scheduled", {
      environmentId: EnvironmentId.make("environment:scheduled"),
      access: "approval-required",
    });
    const service = (
      tasks: ReadonlyArray<ScheduledTask>,
      boundThread: OrchestrationV2ThreadShell | null,
      upserted: Ref.Ref<number>,
      saved: ScheduledTask = tasks[0]!,
      /** Stores each keyed create under the id its key derives, as the real service does. */
      created?: Ref.Ref<ReadonlyArray<ScheduledTask>>,
    ) =>
      makeOrchestratorMcpHarness({
        git: {
          resolvePrimaryRemoteName: () => Effect.succeed("origin"),
          resolveDefaultBranchName: () => Effect.succeed("main"),
          resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
        },
        threads: {
          getThreadShell: (threadId) =>
            Effect.succeed(threadId === boundThreadId ? boundThread : null),
        },
        projects: {
          getById: (id) =>
            Effect.succeedSome({
              id,
              workspaceRoot: "/repo/scheduled",
              defaultModelSelection: saved.modelSelection,
            } as Project),
        },
        scheduledTasks: {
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
        },
      });

    it.effect("lists a webhook task without its URL to a caller that may run it", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service([task()], null, upserted)),
        );
        const listed = yield* mcp.listScheduledTasks(supervisedClient, {
          projectId: scheduledProjectId,
        });
        assert.deepEqual(
          listed.tasks.map((summary) => [summary.webhookUrl, summary.webhookSignature]),
          [[undefined, "none"]],
        );
      }),
    );

    it.effect("lists tasks without their prompts unless one task is named", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const named = task();
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service([named], null, upserted)),
        );
        const listed = yield* mcp.listScheduledTasks(supervisedClient, {
          projectId: scheduledProjectId,
        });
        assert.deepEqual(
          listed.tasks.map((summary) => [summary.scheduledTaskId, summary.prompt]),
          [[named.id, undefined]],
        );
        const one = yield* mcp.listScheduledTasks(supervisedClient, {
          projectId: scheduledProjectId,
          scheduledTaskId: named.id,
        });
        assert.equal(one.tasks[0]?.prompt, named.prompt);
      }),
    );

    it.effect("returns a webhook URL when creating a task, not when updating it", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const hook = task();
        const timer = task({
          schedule: { type: "interval", everyMs: 3_600_000 },
          webhook: undefined,
        });
        const mcpCreate = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service([hook], null, upserted)),
        );
        const created = yield* mcpCreate.scheduleTask(supervisedClient, {
          projectId: scheduledProjectId,
          prompt: hook.prompt,
          schedule: { type: "webhook" },
        });
        assert.equal(created.webhookUrl, "https://t3.example/hooks/secret");
        const mcpUpdate = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service([timer], null, upserted, hook)),
        );
        const converted = yield* mcpUpdate.updateScheduledTask(supervisedClient, {
          scheduledTaskId: timer.id,
          schedule: { type: "webhook" },
        });
        assert.equal(converted.webhookUrl, undefined);
      }),
    );

    it.effect("checks a bound task against its thread's current modes", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const bound = task({ threadId: boundThreadId });
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              [bound],
              liveThreadShell(boundThreadId, { runtimeMode: "full-access" }),
              upserted,
            ),
          ),
        );
        assert.equal(
          (yield* mcp.listScheduledTasks(supervisedClient, { projectId: scheduledProjectId }))
            .tasks[0]?.webhookUrl,
          undefined,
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
              projectId: scheduledProjectId,
              prompt,
              schedule: { type: "webhook" },
              freshSession: true,
              clientRequestId: "nightly",
            });
          yield* create("Check the build");
          assert.equal(
            (yield* create("Something else").pipe(Effect.flip)).code,
            "runtime_mode_escalation_denied",
          );
          assert.equal(yield* Ref.get(upserted), 1);
        }),
    );
  });

  describe("the base branch of an unbound scheduled task", () => {
    const baseProjectId = ProjectId.make("project:scheduled-base");
    const workspaceRoot = "/repo/scheduled-base";
    const existing = makeScheduledTaskFixture(baseProjectId, {
      id: ScheduledTaskId.make("scheduled-task:base"),
      title: "Nightly",
      prompt: "Check the build",
      schedule: { type: "interval", everyMs: 3_600_000 },
      webhook: undefined,
    });
    const client = makeClientScope("scheduled-base", {
      environmentId: EnvironmentId.make("environment:scheduled-base"),
      access: "approval-required",
    });
    const masterRepository: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: (cwd, remoteName) =>
        Effect.succeed(cwd === workspaceRoot && remoteName === "origin" ? "master" : null),
      resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
    };
    const schedule = { type: "interval", everyMs: 3_600_000 } as const;
    const scheduleWith = Effect.fn("OrchestratorMcpServiceTest.scheduleBaseBranch")(function* (
      git: Partial<GitVcsDriver.GitVcsDriver["Service"]>,
      defaults: {
        readonly project: ScheduledTask["modelSelection"] | null;
        readonly environment?: ScheduledTask["modelSelection"];
      } = { project: existing.modelSelection },
    ) {
      const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(
          makeOrchestratorMcpHarness({
            git,
            threads: { getThreadShell: () => Effect.succeed(null) },
            settings:
              defaults.environment === undefined
                ? {}
                : { defaultModelSelection: defaults.environment },
            projects: {
              getById: () =>
                Effect.succeedSome({
                  id: baseProjectId,
                  workspaceRoot,
                  defaultModelSelection: defaults.project,
                } as never),
            },
            scheduledTasks: {
              list: () => Effect.succeed({ tasks: [existing] }),
              upsert: (input) =>
                Ref.update(inputs, (all) => [...all, input]).pipe(Effect.as({ task: existing })),
            },
          }),
        ),
      );
      yield* mcp.scheduleTask(client, {
        projectId: baseProjectId,
        prompt: "Check the build",
        schedule,
      });
      return yield* Ref.get(inputs);
    });

    it.effect("starts from the project's default branch", () =>
      Effect.gen(function* () {
        const inputs = yield* scheduleWith(masterRepository);
        assert.deepEqual(
          inputs.map((i) => i.workspaceStrategy),
          [{ type: "worktree", baseRef: "origin/master", startFromOrigin: true }],
        );
      }),
    );

    it.effect("uses the environment's default model when the project inherits it", () =>
      Effect.gen(function* () {
        const environmentDefault = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
        };
        const inputs = yield* scheduleWith(masterRepository, {
          project: null,
          environment: environmentDefault,
        });
        assert.deepEqual(
          inputs.map((i) => i.modelSelection),
          [environmentDefault],
        );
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
        name: "no recorded HEAD, remote main and a stale local master",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/heads/master", "refs/remotes/origin/main"],
        baseRef: "origin/main",
      },
      {
        name: "a recorded HEAD whose branch is gone",
        remote: "origin",
        remoteDefault: "main",
        refs: ["refs/heads/main", "refs/remotes/origin/master"],
        baseRef: "origin/master",
      },
      {
        name: "a remote not called origin",
        remote: "upstream",
        remoteDefault: "develop",
        refs: ["refs/remotes/upstream/develop"],
        baseRef: "upstream/develop",
      },
    ])("$name starts from $baseRef", ({ remote, remoteDefault, refs, baseRef }) =>
      Effect.gen(function* () {
        const inputs = yield* scheduleWith({
          resolvePrimaryRemoteName: (cwd) =>
            remote === null
              ? Effect.fail(
                  new GitCommandError({
                    operation: "GitVcsDriver.test",
                    command: "git",
                    cwd,
                    detail: "No git remote is configured.",
                  }),
                )
              : Effect.succeed(remote),
          resolveDefaultBranchName: () => Effect.succeed(remoteDefault),
          resolveCommit: ({ cwd, revision }) =>
            refs.includes(revision)
              ? Effect.succeed({ commitSha: "abc123" })
              : Effect.fail(
                  new GitCommandError({
                    operation: "GitVcsDriver.test",
                    command: "git",
                    cwd,
                    detail: "Needed a single revision",
                  }),
                ),
        });
        assert.deepEqual(
          inputs.map((i) => i.workspaceStrategy),
          [{ type: "worktree", baseRef, startFromOrigin: true }],
        );
      }),
    );
  });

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
        const providers: ReadonlyArray<ServerProvider> = [
          makeProviderSnapshot({
            instanceId: codexInstanceId,
            driver,
            models: [
              modelEntry(inherited.model, { aliases: ["gpt"] }),
              modelEntry("other-model"),
              modelEntry("ultracode-model", {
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
              }),
            ],
          }),
          makeProviderSnapshot({
            instanceId: peerId,
            driver,
            models: [
              modelEntry(inherited.model),
              modelEntry("peer-second", { aliases: ["peer-second-previous"] }),
              modelEntry("peer-third"),
            ],
          }),
          makeProviderSnapshot({
            instanceId: antigravityId,
            driver: ProviderDriverKind.make("antigravity"),
            models: [
              modelEntry("gemini-4-neon", {
                name: "Gemini 4 Neon",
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
              }),
            ],
          }),
        ];
        type OptCase = readonly [
          name: string,
          target: unknown,
          expected: {
            readonly instanceId: ProviderInstanceId;
            readonly model: string;
            readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
          },
          extra?: {
            readonly retry?: true;
            readonly parent?: Parameters<typeof parentProjection>[1];
            readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
          },
        ];
        const cases: ReadonlyArray<OptCase> = [
          [
            "partial override",
            { options: override },
            { ...inherited, options: [...override, inherited.options[1]] },
          ],
          ["clear with array", { options: [] }, { ...inherited, options: [] }],
          ["clear with object", { options: {} }, { ...inherited, options: [] }],
          ["same model by alias", { model: "GPT" }, { ...inherited, model: "GPT" }],
          [
            "parent named the same model by alias",
            { model: inherited.model },
            inherited,
            { parent: { ...inherited, model: "gpt" } },
          ],
          [
            "change model",
            { model: "other-model" },
            { instanceId: codexInstanceId, model: "other-model" },
          ],
          [
            "change provider with override",
            { providerInstanceId: peerId, options: { reasoningEffort: "max" } },
            { instanceId: peerId, model: inherited.model, options: override },
          ],
          [
            "change provider without a model skips hidden models and follows the user's order",
            { providerInstanceId: peerId },
            { instanceId: peerId, model: "peer-third" },
            {
              settings: {
                providerModelPreferences: {
                  [peerId]: {
                    hiddenModels: [inherited.model],
                    modelOrder: ["removed", "removed", inherited.model, "peer-third"],
                  },
                },
              },
            },
          ],
          [
            "change provider without a model falls back to the first listed model when every model is hidden",
            { providerInstanceId: peerId },
            { instanceId: peerId, model: inherited.model },
            {
              settings: {
                providerModelPreferences: {
                  [peerId]: {
                    hiddenModels: [inherited.model, "peer-second", "peer-third"],
                    modelOrder: [],
                  },
                },
              },
            },
          ],
          [
            "a retry resolves the default from the provider's own order, not the user's star",
            { providerInstanceId: peerId },
            { instanceId: peerId, model: inherited.model },
            { retry: true, settings: { favorites: [{ provider: peerId, model: "peer-third" }] } },
          ],
          [
            "a retry is not refused for options its model no longer accepts",
            { model: "ultracode-model", options: { effort: "low" } },
            { instanceId: codexInstanceId, model: "ultracode-model" },
            { retry: true },
          ],
          [
            "change provider without a model prefers the user's top starred model",
            { providerInstanceId: peerId },
            { instanceId: peerId, model: "peer-second" },
            {
              settings: {
                favorites: [{ provider: peerId, model: "peer-second-previous" }],
                providerModelPreferences: {
                  [peerId]: { hiddenModels: [inherited.model], modelOrder: ["peer-third"] },
                },
              },
            },
          ],
          [
            "Antigravity model with a thinking suffix",
            { providerInstanceId: antigravityId, model: "gemini-4-neon-high" },
            {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
          ],
          [
            "explicit Antigravity thinking overrides the suffix",
            {
              providerInstanceId: antigravityId,
              model: "gemini-4-neon-high",
              options: { thought_level: "medium" },
            },
            {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "medium" }],
            },
          ],
          [
            "clear Antigravity suffix options",
            { providerInstanceId: antigravityId, model: "gemini-4-neon-high", options: {} },
            { instanceId: antigravityId, model: "gemini-4-neon", options: [] },
          ],
          [
            "old Ultracode effort level",
            { model: "ultracode-model", options: { effort: "ultracode" } },
            {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [
                { id: "effort", value: "xhigh" },
                { id: "ultracode", value: true },
              ],
            },
          ],
        ];

        for (const [name, target, expected, extra] of cases) {
          const commands: Array<unknown> = [];
          const task = makeAppOwnedTask({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            providerInstanceId: expected.instanceId,
            model: expected.model,
          });
          const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              makeOrchestratorMcpHarness({
                threads: makeDelegatingThreads({
                  task,
                  commands,
                  modelSelection: extra?.parent ?? inherited,
                  extra: { hasReceipt: () => Effect.succeed(extra?.retry === true) },
                }),
                settings: extra?.settings ?? {},
                providers,
                adapters: [codexInstanceId, peerId, antigravityId],
              }),
            ),
          );
          assert.deepEqual(
            (yield* service.capabilities(scope)).inheritedOptions,
            inherited.options,
          );
          yield* service.delegateTask(scope, {
            task: "Review the change.",
            target: yield* decodeTarget(target),
            mode: "async",
            clientRequestId: name,
          });
          assert.deepEqual(
            (commands[0] as { modelSelection: unknown }).modelSelection,
            expected,
            name,
          );
        }
      }),
  );

  it.effect("a task may pick the agent's own mode only from a full-access parent", () =>
    Effect.gen(function* () {
      const agentId = ProviderInstanceId.make("acp-agent");
      const mode = [{ id: "_t3/session-mode", value: "yolo" }] as const;
      const agentProvider = makeProviderSnapshot({
        instanceId: agentId,
        driver: ProviderDriverKind.make("acpRegistry"),
        models: [
          modelEntry("default", {
            name: "Default",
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
          }),
        ],
      });
      const delegateFrom = Effect.fn("OrchestratorMcpServiceTest.delegateFrom")(function* (
        runtimeMode: "approval-required" | "full-access",
        held: ReadonlyArray<{ readonly id: string; readonly value: unknown }> | undefined,
      ) {
        const commands: Array<unknown> = [];
        const task = makeAppOwnedTask({
          id: taskId,
          threadId: parentThreadId,
          childThreadId,
          providerInstanceId: agentId,
          model: "default",
        });
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            makeOrchestratorMcpHarness({
              threads: makeDelegatingThreads({
                task,
                commands,
                modelSelection: {
                  instanceId: agentId,
                  model: "default",
                  ...(held === undefined ? {} : { options: held }),
                },
                threadOverrides: { runtimeMode },
              }),
              providers: [agentProvider],
              adapters: [agentId],
            }),
          ),
        );
        const target = yield* decodeTarget({ options: mode });
        const outcome = yield* service
          .delegateTask(scope, {
            task: "Review the change.",
            target,
            mode: "async",
            clientRequestId: `mode-${runtimeMode}-${held === undefined ? "new" : "held"}`,
          })
          .pipe(Effect.exit);
        return { outcome, commands };
      });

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

  describe("resolveRuntimeMode", () => {
    const muse = {
      modelSelection: { instanceId: ProviderInstanceId.make("muse"), model: "muse-model" },
      supportedRuntimeModes: ["approval-required", "full-access"] as const,
    };

    it.effect("steps an inherited mode down to the broadest one the provider offers", () =>
      Effect.gen(function* () {
        assert.equal(yield* resolveRuntimeMode("full-access", "inherit", muse), "full-access");
        assert.equal(yield* resolveRuntimeMode("auto", undefined, muse), "approval-required");
      }),
    );
  });
});

describe("OrchestratorMcpService thread lookup", () => {
  const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
  const client = makeClientScope("thread-lookup", {
    environmentId: EnvironmentId.make("environment:thread-lookup"),
  });

  it.effect("refuses waiting without orchestration capability before reading the target", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const error = yield* mcp
        .waitForThread({ ...client, capabilities: new Set() }, { threadId: bareId })
        .pipe(Effect.flip);
      assert.equal(error.code, "capability_denied");
    }).pipe(
      Effect.provide(
        makeOrchestratorMcpHarness({
          threads: { getThreadShell: () => Effect.die("Unauthorized target access") },
        }),
      ),
    ),
  );
});

describe("OrchestratorMcpService thread list", () => {
  const client = makeClientScope("thread-list", {
    environmentId: EnvironmentId.make("environment:thread-list"),
  });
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
  const awaitingCommand = (id: string, projectId: string) => ({
    ...shell(id, projectId, false),
    activityRunStatus: null,
    pendingBackgroundTasks: [
      { taskId: "sleep-600", kind: "command" as const, awaited: true as const },
    ],
  });
  const shells = [
    shell("thread:a-snoozed", "project:a", true),
    { ...shell("thread:a-awake", "project:a", false), title: "Re\u0301sume\u0301 parser fix" },
    shell("thread:b-snoozed", "project:b", true, true, true),
    awaitingCommand("thread:a-awaiting-command", "project:a"),
    {
      ...shell("thread:c-settled", "project:c", false),
      settledOverride: "settled" as const,
      settledAt: DateTime.makeUnsafe("2026-01-02T00:00:00Z"),
    },
    awaitingCommand("thread:c-awaiting-command", "project:c"),
  ];
  const shellRequests: Array<ReadonlyArray<ThreadId>> = [];
  const service = makeOrchestratorMcpHarness({
    threads: {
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
          })),
        ),
      getShellSnapshot: (options) => {
        const threadIds = options?.threadIds ?? shells.map((thread) => thread.id);
        shellRequests.push(threadIds);
        return Effect.succeed({
          threads: shells.filter((thread) => threadIds.includes(thread.id)),
        } as never);
      },
    },
    projects: {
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
    },
  });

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
        listed.threads.map((t) => [t.threadId, t.projectId]),
        [
          ["thread:a-snoozed", "project:a"],
          ["thread:b-snoozed", "project:b"],
        ],
      );
      assert.deepStrictEqual(
        listed.threads.map((t) => [t.pinned, t.blockedOnThreadWait]),
        [
          [false, false],
          [true, true],
        ],
      );
      assert.deepStrictEqual(
        listed.threads.map((t) => t.pendingBackgroundTasks),
        [
          [],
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
      );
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
});

describe("OrchestratorMcpService thread stop", () => {
  const driver = ProviderDriverKind.make("codex");
  const instanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId, model: "gpt-5.4" };
  const threadId = ThreadId.make("thread:mcp-stop");
  const client = makeClientScope("mcp-stop", {
    environmentId: EnvironmentId.make("environment:mcp-stop"),
  });

  // A provider whose turns run until they are interrupted.
  const liveAdapter = (cwd: string): ProviderAdapter.ProviderAdapterV2["Service"] => ({
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: Effect.fn("OrchestratorMcpServiceTest.openSession")(function* (input) {
      const now = yield* DateTime.now;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const unused = () => Effect.die("unused");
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
        steerTurn: unused,
        interruptTurn: () => Effect.void,
        respondToRuntimeRequest: unused,
        readThreadSnapshot: unused,
        rollbackThread: unused,
        forkThread: unused,
      };
    }),
  });

  it.effect.each([
    {
      name: "a running turn with a queued message",
      queued: true,
      stop: { reason: "Make room", message: "Stopped by an agent: Make room" },
    },
  ])("t3_thread_interrupt stop reports the run it interrupted on $name", ({ queued, stop }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("mcp-thread-stop");
      const layerTest = makeRealOrchestratorMcpHarness({
        name: "mcp-thread-stop",
        adapters: [liveAdapter(cwd)],
      });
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
        const awaitRunningTurn = (predicate: (tid: ThreadId) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" &&
                event.payload.status === "running" &&
                predicate(event.threadId),
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* seedParentThread({
          threadId,
          projectId: ProjectId.make("project:mcp-stop"),
          title: "Stop",
          modelSelection,
          worktreePath: cwd,
        });
        const running = yield* awaitRunningTurn(() => true);
        yield* send("work", "start_immediately");
        yield* worker.drain();
        yield* Fiber.join(running);
        if (queued) yield* send("later", "queue_after_active");
        const before = yield* orchestrator.getThreadProjection(threadId);
        const runningRun = before.runs.find((run) => run.status === "running")!;
        assert.equal(before.runs.filter((run) => run.status === "queued").length, queued ? 1 : 0);
        // A task the thread delegated, running when the thread is stopped.
        const childRunning = yield* awaitRunningTurn((tid) => tid !== threadId);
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

        assert.deepEqual(
          yield* service.interruptThread(client, {
            threadId,
            stop: true,
            clientRequestId: "stop",
            ...(stop.reason === undefined ? {} : { reason: stop.reason }),
          }),
          { threadId, runId: runningRun.id, status: "interrupt_requested" },
        );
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
        assert.deepEqual(yield* interruptMessages(childThreadId), [stop.message]);
      }).pipe(Effect.provide(layerTest));
    }),
  );
});
