import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { threadWorkflowSummary } from "@t3tools/contracts/workflow";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadWorkflowMcp from "../mcp/toolkits/workflow/threadWorkflow.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapter.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for workflow phase tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const makeLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerProjection = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(layerDatabase),
  );
  const layerHarness = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-workflow" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  return Layer.mergeAll(
    NodeCrypto.layer,
    layerDatabase,
    layerProjection,
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    layerHarness,
  );
};

const createThread = (threadId: ThreadId, title = "Workflow test thread") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:workflow"),
      title,
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    return orchestrator;
  });

const recordRun = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly eventId: string;
  readonly type: "run.created" | "run.updated";
}) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const run: OrchestrationV2Run = {
      id: input.runId,
      threadId: input.threadId,
      ordinal: input.ordinal,
      userMessageId: MessageId.make(`msg:${input.runId}`),
      providerInstanceId: instanceId,
      providerThreadId: null,
      rootNodeId: null,
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      status: input.status,
      requestedAt: now,
      startedAt: now,
      completedAt:
        input.status === "running" ||
        input.status === "waiting" ||
        input.status === "starting" ||
        input.status === "preparing" ||
        input.status === "queued"
          ? null
          : now,
      activeAttemptId: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    yield* sink.write({
      events: [
        {
          type: input.type,
          id: EventId.make(input.eventId),
          threadId: input.threadId,
          runId: input.runId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: run,
        },
      ],
    });
  });

it.effect(
  "W1 (Completion): requires evidence for all required checks before DONE and allows plan-only completion without BUILD",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:w1-full");
      const orchestrator = yield* createThread(threadId);
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      // Existing thread starts with no workflow state and acquires it on first use.
      assert.isUndefined((yield* projections.getThread(threadId)).workflowState);
      assert.isUndefined((yield* projections.getThreadShell(threadId))?.workflow);

      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w1-frame"),
        threadId,
        operation: {
          action: "frame",
          outcome: "Ship workflow state machine",
          scope: "packages/contracts + apps/server",
          acceptanceChecks: [
            { id: "chk-1", description: "Contracts decode", required: true, owner: "backend" },
            { id: "chk-2", description: "Integration passes", required: true, owner: "verifier" },
          ],
        },
      });

      const afterFrame = (yield* projections.getThread(threadId)).workflowState;
      assert.isNotNull(afterFrame);
      assert.equal(afterFrame?.stage, "FRAME");
      assert.equal(afterFrame?.auto, true);
      assert.equal(afterFrame?.repairRound, 0);

      // Shell summary agrees with thread projection (regression property for ac7576213).
      const shellAfterFrame = yield* projections.getThreadShell(threadId);
      expect(shellAfterFrame?.workflow).toEqual(threadWorkflowSummary(afterFrame));

      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w1-explore"),
        threadId,
        operation: {
          action: "explore",
          designDecision: "Persist workflowState on OrchestrationV2AppThread",
          observations: ["orchestration_v2_projection_threads stores payload_json atomically"],
        },
      });

      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w1-build"),
        threadId,
        operation: {
          action: "build",
          deliverable: "ThreadWorkflowDecider + MCP workflow_phase",
          workers: [
            {
              workerId: "workflow-backend",
              scope: "decider and MCP",
              status: "completed",
            },
          ],
        },
      });

      // Attach evidence for ONLY chk-1.
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w1-prove-1"),
        threadId,
        operation: {
          action: "prove",
          evidence: [
            { checkId: "chk-1", status: "passed", evidence: "contracts typecheck exit 0" },
          ],
        },
      });

      // Attempt to enter DONE with evidence for only 1 of 2 required checks -> MUST fail.
      const prematureDone = yield* Effect.exit(
        orchestrator.dispatch({
          type: "thread.workflow-phase",
          commandId: CommandId.make("w1-done-fail"),
          threadId,
          operation: { action: "complete" },
        }),
      );
      assert.isTrue(Exit.isFailure(prematureDone));
      assert.equal((yield* projections.getThread(threadId)).workflowState?.stage, "PROVE");

      // Attach evidence for chk-2, then complete -> MUST succeed.
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w1-prove-2"),
        threadId,
        operation: {
          action: "prove",
          evidence: [{ checkId: "chk-2", status: "passed", evidence: "vitest 100% green" }],
        },
      });

      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w1-done-ok"),
        threadId,
        operation: { action: "complete" },
      });

      const finalState = (yield* projections.getThread(threadId)).workflowState;
      assert.equal(finalState?.stage, "DONE");
      assert.equal((yield* projections.getThreadShell(threadId))?.workflow?.stage, "DONE");

      // Plan-only request can finish after checking the plan without entering BUILD.
      const planThreadId = ThreadId.make("thread:w1-plan-only");
      yield* createThread(planThreadId, "Plan-only request");
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w1-plan-frame"),
        threadId: planThreadId,
        operation: {
          action: "frame",
          outcome: "Design migration plan",
          scope: "docs/plan.md",
          planOnly: true,
          acceptanceChecks: [
            { id: "plan-check", description: "Plan covers rollback", required: true },
          ],
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w1-plan-explore"),
        threadId: planThreadId,
        operation: {
          action: "explore",
          designDecision: "Use additive migration 136",
          observations: ["Existing 135 exists on feat/usage-comparison"],
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w1-plan-prove"),
        threadId: planThreadId,
        operation: {
          action: "prove",
          evidence: [
            { checkId: "plan-check", status: "passed", evidence: "Rollback steps verified" },
          ],
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w1-plan-done"),
        threadId: planThreadId,
        operation: { action: "complete" },
      });
      const planState = (yield* projections.getThread(planThreadId)).workflowState;
      assert.equal(planState?.stage, "DONE");
      assert.isFalse(planState?.satisfiedStages.includes("BUILD") ?? true);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "W2 (Authority and resume): interrupting main run, reconnecting, and rejecting late child + superseded run transitions",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:w2-authority");
      const orchestrator = yield* createThread(threadId);
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      const run1 = RunId.make("run:main-1");
      const run2 = RunId.make("run:main-2");

      yield* recordRun({
        threadId,
        runId: run1,
        ordinal: 1,
        status: "running",
        eventId: "ev:run1-created",
        type: "run.created",
      });

      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w2-frame"),
        threadId,
        actorRole: "main",
        actorRunId: run1,
        operation: {
          action: "frame",
          outcome: "Deliver resilient workflow",
          scope: "orchestration-v2",
          acceptanceChecks: [
            { id: "c1", description: "Check 1", required: true, owner: "worker-a" },
            { id: "c2", description: "Check 2", required: true, owner: "worker-b" },
          ],
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w2-explore"),
        threadId,
        actorRole: "main",
        actorRunId: run1,
        operation: {
          action: "explore",
          designDecision: "Enforce main run ownership",
          observations: ["ProjectionStore tracks run ordinals and statuses"],
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w2-build"),
        threadId,
        actorRole: "main",
        actorRunId: run1,
        operation: {
          action: "build",
          deliverable: "Authority checks wired",
          workers: [{ workerId: "worker-a", scope: "server", status: "active" }],
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w2-prove-c1"),
        threadId,
        actorRole: "main",
        actorRunId: run1,
        operation: {
          action: "prove",
          evidence: [{ checkId: "c1", status: "passed", evidence: "unit suite passed" }],
        },
      });

      const snapshotBeforeInterrupt = (yield* projections.getThread(threadId)).workflowState!;

      // Interrupt main run R1, then reconnect with main run R2.
      yield* recordRun({
        threadId,
        runId: run1,
        ordinal: 1,
        status: "interrupted",
        eventId: "ev:run1-interrupted",
        type: "run.updated",
      });
      yield* recordRun({
        threadId,
        runId: run2,
        ordinal: 2,
        status: "running",
        eventId: "ev:run2-created",
        type: "run.created",
      });

      // Deliver a late child completion -> MUST fail and not advance parent.
      const lateChild = yield* Effect.exit(
        orchestrator.dispatch({
          type: "thread.workflow-phase",
          commandId: CommandId.make("w2-late-child"),
          threadId,
          actorRole: "child",
          actorRunId: run2,
          operation: {
            action: "prove",
            evidence: [{ checkId: "c2", status: "passed", evidence: "child claims done" }],
          },
        }),
      );
      assert.isTrue(Exit.isFailure(lateChild));

      // Deliver a late transition from superseded run R1 -> MUST fail and not advance parent.
      const lateSuperseded = yield* Effect.exit(
        orchestrator.dispatch({
          type: "thread.workflow-phase",
          commandId: CommandId.make("w2-late-run1"),
          threadId,
          actorRole: "main",
          actorRunId: run1,
          operation: {
            action: "prove",
            evidence: [{ checkId: "c2", status: "passed", evidence: "stale run1 evidence" }],
          },
        }),
      );
      assert.isTrue(Exit.isFailure(lateSuperseded));

      // Original scope, stage, owners, and evidence survive intact.
      const afterLateEvents = (yield* projections.getThread(threadId)).workflowState!;
      expect(afterLateEvents.scope).toBe(snapshotBeforeInterrupt.scope);
      expect(afterLateEvents.stage).toBe(snapshotBeforeInterrupt.stage);
      expect(afterLateEvents.workers).toEqual(snapshotBeforeInterrupt.workers);
      expect(afterLateEvents.acceptanceChecks).toEqual(snapshotBeforeInterrupt.acceptanceChecks);
      expect(afterLateEvents.ownerRunId).toBe(run1);

      // Current main run R2 can resume and finish the parent workflow.
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w2-run2-resume"),
        threadId,
        actorRole: "main",
        actorRunId: run2,
        operation: { action: "resume" },
      });
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w2-run2-prove-c2"),
        threadId,
        actorRole: "main",
        actorRunId: run2,
        operation: {
          action: "prove",
          evidence: [{ checkId: "c2", status: "passed", evidence: "reconnected run2 proof" }],
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w2-run2-complete"),
        threadId,
        actorRole: "main",
        actorRunId: run2,
        operation: { action: "complete" },
      });

      const doneState = (yield* projections.getThread(threadId)).workflowState!;
      assert.equal(doneState.stage, "DONE");
      assert.equal(doneState.ownerRunId, run2);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "W3 (Review scope): only blocking regression reopens work, adds one repair round, and retains unaffected passing check evidence",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:w3-review");
      const orchestrator = yield* createThread(threadId);
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w3-frame"),
        threadId,
        operation: {
          action: "frame",
          outcome: "Fix payment settlement",
          scope: "settlement module",
          acceptanceChecks: [
            { id: "c1", description: "Ledger balanced", required: true },
            { id: "c2", description: "Webhook idempotent", required: true },
          ],
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w3-explore"),
        threadId,
        operation: {
          action: "explore",
          designDecision: "Use dedupe key",
          observations: ["Duplicates arrive within 200ms"],
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w3-build"),
        threadId,
        operation: { action: "build", deliverable: "Dedupe table wired" },
      });
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w3-prove"),
        threadId,
        operation: {
          action: "prove",
          evidence: [
            { checkId: "c1", status: "passed", evidence: "ledger test passed" },
            { checkId: "c2", status: "passed", evidence: "webhook test passed" },
          ],
        },
      });

      // Unrelated cleanup-only review does NOT reopen work or increment repairRound.
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w3-review-nonblocking"),
        threadId,
        operation: {
          action: "review",
          findings: [{ id: "f-style", summary: "Prefer shorter var name", category: "cleanup" }],
        },
      });
      const afterCleanupOnly = (yield* projections.getThread(threadId)).workflowState!;
      assert.equal(afterCleanupOnly.stage, "PROVE");
      assert.equal(afterCleanupOnly.repairRound, 0);

      // Mixed batch: unrelated cleanup + real regression affecting ONLY c2.
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w3-review-mixed"),
        threadId,
        operation: {
          action: "review",
          findings: [
            { id: "f-cleanup", summary: "Tidy comment wording", category: "cleanup" },
            {
              id: "f-regression",
              summary: "Duplicate webhook slips through on retry",
              category: "regression",
              affectedCheckIds: ["c2"],
            },
          ],
        },
      });

      const afterMixed = (yield* projections.getThread(threadId)).workflowState!;
      assert.equal(afterMixed.stage, "BUILD");
      assert.equal(afterMixed.repairRound, 1);

      const c1 = afterMixed.acceptanceChecks.find((check) => check.id === "c1")!;
      const c2 = afterMixed.acceptanceChecks.find((check) => check.id === "c2")!;
      // Unaffected check retains its passing status and evidence.
      assert.equal(c1.status, "passed");
      assert.equal(c1.evidence, "ledger test passed");
      // Affected check is invalidated and must be re-proved.
      assert.equal(c2.status, "pending");
      assert.isNull(c2.evidence);

      // Design invalidation returns to EXPLORE and adds one repair round.
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w3-review-design"),
        threadId,
        operation: {
          action: "review",
          findings: [
            {
              id: "f-design",
              summary: "Webhook payload omits idempotency key on v1 callers",
              category: "design_invalidation",
            },
          ],
        },
      });
      const afterDesign = (yield* projections.getThread(threadId)).workflowState!;
      assert.equal(afterDesign.stage, "EXPLORE");
      assert.equal(afterDesign.repairRound, 2);

      // BLOCKED preserves interruptedStage and records resumeCondition; resume restores EXPLORE.
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w3-block"),
        threadId,
        operation: {
          action: "block",
          reason: "Waiting on partner webhook schema",
          resumeCondition: "Receive v1 payload sample",
        },
      });
      const blockedState = (yield* projections.getThread(threadId)).workflowState!;
      assert.equal(blockedState.stage, "BLOCKED");
      assert.equal(blockedState.interruptedStage, "EXPLORE");
      assert.equal(blockedState.blocker?.resumeCondition, "Receive v1 payload sample");

      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("w3-resume"),
        threadId,
        operation: { action: "resume", resolution: "Sample received" },
      });
      const resumedState = (yield* projections.getThread(threadId)).workflowState!;
      assert.equal(resumedState.stage, "EXPLORE");
      assert.isNull(resumedState.interruptedStage);
      assert.isNull(resumedState.blocker);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "MCP workflow_phase tool: supports accepted plans, read/write lifecycle, and blocks subagent calls",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:mcp-workflow");
      const baseLayer = makeLayer();
      const callTool = (
        input: Record<string, unknown>,
        scope: Partial<McpInvocationContext.McpInvocationScope>,
      ) =>
        Effect.gen(function* () {
          const toolkit = yield* ThreadWorkflowMcp.ThreadWorkflowToolkit;
          return yield* toolkit.handle("workflow_phase", input as never).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((parts) => parts.at(-1)?.result),
          );
        }).pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ThreadWorkflowMcp.layer).pipe(
              Layer.provideMerge(
                Layer.succeed(McpInvocationContext.McpInvocationContext, {
                  environmentId: EnvironmentId.make("env:test"),
                  requestNamespace: "thread:test",
                  thread: {
                    threadId,
                    providerSessionId: "sess-1",
                    providerInstanceId: instanceId,
                  },
                  client: undefined,
                  capabilities: new Set(["orchestration" as const]),
                  issuedAt: 0,
                  ...scope,
                }),
              ),
            ),
          ),
        );

      yield* Effect.gen(function* () {
        yield* createThread(threadId, "MCP workflow thread");
        yield* recordRun({
          threadId,
          runId: RunId.make("run:mcp-main-1"),
          ordinal: 1,
          status: "running",
          eventId: "ev:mcp-run1",
          type: "run.created",
        });

        // Status on untouched thread returns null cleanly.
        const initialStatus = yield* callTool({ action: "status" }, {});
        expect(initialStatus).toEqual({
          threadId,
          workflowState: null,
          summary: null,
        });

        // Previously accepted plan satisfies FRAME and EXPLORE (regression property for 0de5742b0).
        const accepted = yield* callTool(
          {
            action: "frame",
            outcome: "Implement feature from approved plan",
            scope: "apps/server",
            acceptanceChecks: [{ id: "c1", description: "Tests pass", required: true }],
            acceptedPlan: {
              planId: "plan-42",
              summary: "Approved architecture",
              coveredStages: ["FRAME", "EXPLORE"],
            },
          },
          {},
        );
        expect(accepted).toMatchObject({
          workflowState: { satisfiedStages: ["FRAME", "EXPLORE"] },
        });

        // Re-accepting the same planId is idempotent (regression property for c1abdd94c / ffc7ba515).
        const reaccepted = yield* callTool(
          {
            action: "accept_plan",
            acceptedPlan: {
              planId: "plan-42",
              summary: "Approved architecture",
              coveredStages: ["FRAME", "EXPLORE"],
            },
          },
          {},
        );
        expect(reaccepted).toMatchObject({
          workflowState: {
            acceptedPlans: [expect.objectContaining({ planId: "plan-42" })],
          },
        });

        // Because EXPLORE was already satisfied by the accepted plan, BUILD is immediately allowed.
        const built = yield* callTool(
          {
            action: "build",
            deliverable: "Implemented directly from accepted plan",
          },
          {},
        );
        expect((built as { workflowState: { stage: string } }).workflowState.stage).toBe("BUILD");

        // Subagent cannot advance parent via MCP workflow_phase.
        const subagentAttempt = yield* callTool(
          {
            action: "prove",
            evidence: [{ checkId: "c1", status: "passed", evidence: "subagent claim" }],
          },
          {
            thread: {
              threadId,
              providerSessionId: "sess-child",
              providerInstanceId: instanceId,
              subagent: true,
            },
          },
        );
        expect(subagentAttempt).toMatchObject({
          code: "orchestration_error",
        });
        expect((subagentAttempt as { message: string }).message).toContain("Child or subagent");

        const workflowTool = ThreadWorkflowMcp.ThreadWorkflowToolkit.tools.workflow_phase;
        expect(Context.get(workflowTool.annotations, Tool.Destructive)).toBe(false);
        expect(Context.get(workflowTool.annotations, Tool.Readonly)).toBe(false);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            baseLayer,
            Layer.effect(
              ThreadManagementService.ThreadManagementService,
              Effect.gen(function* () {
                const orchestrator = yield* Orchestrator.OrchestratorV2;
                const projections = yield* ProjectionStore.ProjectionStoreV2;
                return {
                  dispatch: orchestrator.dispatch,
                  getThreadProjection: projections.getThreadProjection,
                  getThreadRecords: projections.getThreadRecords,
                  getProjectThreadRecords: (input: {
                    readonly threadId: ThreadId;
                    readonly fields?: Parameters<typeof projections.getThreadRecords>[1];
                  }) => projections.getThreadRecords(input.threadId, input.fields ?? []),
                  getThreadShell: projections.getThreadShell,
                  listActiveShellIndex: projections.listActiveShellIndex,
                } as unknown as ThreadManagementService.ThreadManagementService["Service"];
              }),
            ).pipe(Layer.provide(baseLayer)),
          ),
        ),
      );
    }),
);
