import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ThreadWorkflowPhaseOperation,
  ThreadWorkflowState,
} from "@t3tools/contracts/workflow";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapter.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { decideThreadWorkflowState, deriveWorkflowAuthority } from "./ThreadWorkflowDecider.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

/**
 * Bounded model (R1, R2, child C1; depth <= 10) checking child isolation,
 * no superseded-run advance, state survival across interruption, and completion soundness.
 */

const R1 = RunId.make("run:model-r1");
const R2 = RunId.make("run:model-r2");
const FIXED_NOW = DateTime.makeUnsafe("2026-12-09T20:00:00.000Z");

type R1Status = "running" | "interrupted";
type R2Status = "absent" | "running";

interface ModelState {
  readonly r1: R1Status;
  readonly r2: R2Status;
  readonly workflow: ThreadWorkflowState | null;
}

function nextMainOperation(state: ThreadWorkflowState | null): ThreadWorkflowPhaseOperation {
  if (state === null) {
    return {
      action: "frame",
      outcome: "Bounded invariant task",
      scope: "orchestration-v2",
      acceptanceChecks: [
        { id: "c1", description: "First check", required: true, owner: "owner-1" },
        { id: "c2", description: "Second check", required: true, owner: "owner-2" },
      ],
    };
  }
  if (!state.satisfiedStages.includes("EXPLORE")) {
    return {
      action: "explore",
      designDecision: "Server-owned authority",
      observations: ["Run status is persisted in projection_runs"],
    };
  }
  if (!state.satisfiedStages.includes("BUILD")) {
    return {
      action: "build",
      deliverable: "Decider wired",
      workers: [{ workerId: "w1", scope: "server", status: "active" }],
    };
  }
  const c1 = state.acceptanceChecks.find((c) => c.id === "c1");
  if (c1?.status !== "passed") {
    return {
      action: "prove",
      evidence: [{ checkId: "c1", status: "passed", evidence: "proof-c1" }],
    };
  }
  const c2 = state.acceptanceChecks.find((c) => c.id === "c2");
  if (c2?.status !== "passed") {
    return {
      action: "prove",
      evidence: [{ checkId: "c2", status: "passed", evidence: "proof-c2" }],
    };
  }
  return { action: "complete" };
}

function modelRuns(
  state: ModelState,
): ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "status">> {
  const runs: Array<Pick<OrchestrationV2Run, "id" | "ordinal" | "status">> = [
    { id: R1, ordinal: 1, status: state.r1 },
  ];
  if (state.r2 === "running") {
    runs.push({ id: R2, ordinal: 2, status: "running" });
  }
  return runs;
}

it("keeps proof, phase and worker ownership scoped across main handoffs and repairs", () => {
  const frame = nextMainOperation(null);
  assert(frame.action === "frame");
  const explore = {
    action: "explore",
    designDecision: "design",
    observations: ["observed"],
  } as const;
  const worker = { workerId: "w", scope: "server", status: "active" } as const;
  const build = { action: "build", deliverable: "server", workers: [worker] } as const;
  for (const field of ["scope", "outcome"] as const) {
    for (const ownerRunId of [R1, null, undefined]) {
      for (const category of ["design_invalidation", "regression"] as const) {
        let current: ThreadWorkflowState | null = null;
        let actorRunId = R1;
        const step = (operation: ThreadWorkflowPhaseOperation, rejected = false) => {
          const result = decideThreadWorkflowState({
            current,
            operation,
            actorRunId,
            actorRole: "main",
            now: FIXED_NOW,
            authority: deriveWorkflowAuthority(
              modelRuns({
                r1: "running",
                r2: actorRunId === R1 ? "absent" : "running",
                workflow: current,
              }),
            ),
          });
          if (rejected) {
            expect(Result.isFailure(result)).toBe(true);
            return current!;
          }
          assert(Result.isSuccess(result), Result.isFailure(result) ? result.failure : "");
          current = result.success;
          return current;
        };
        step(frame);
        step(explore);
        step({ ...build, workers: [{ ...worker, role: "reviewer", ownerRunId }] });
        actorRunId = R2;
        step({ action: "resume" });
        expect(step(build).workers[0]).toMatchObject({
          ownerRunId: ownerRunId === undefined ? R1 : ownerRunId,
          role: "reviewer",
        });
        step(explore, true);
        const prove = {
          action: "prove",
          evidence: frame.acceptanceChecks.map(({ id }) => ({
            checkId: id,
            status: "passed" as const,
            evidence: "verified",
          })),
        } as const;
        step(prove);
        step(build, true);
        step(explore, true);
        expect(step(frame).stage).toBe("PROVE");
        const repair = step({
          action: "review",
          findings: [{ id: "issue", category, summary: "repair", affectedCheckIds: ["c1"] }],
        });
        expect(repair.stage).toBe(category === "design_invalidation" ? "EXPLORE" : "BUILD");
        expect(repair.acceptanceChecks.map((c) => c.status)).toEqual(["pending", "passed"]);
        if (repair.stage === "EXPLORE") step(explore);
        step(build);
        step(prove);
        step({ action: "complete" });
        step(prove, true);
        const fresh = step({ ...frame, [field]: "different" });
        expect(fresh.satisfiedStages).toEqual(["FRAME"]);
        for (const check of fresh.acceptanceChecks) {
          expect(check).toMatchObject({
            status: "pending",
            evidence: null,
            verifiedAt: null,
            verifiedRound: null,
            verifiedByRunId: null,
          });
        }
        step({ action: "complete" }, true);
        step(explore);
        step(build);
        step({ ...prove, evidence: prove.evidence.slice(0, 1) });
        step({ action: "complete" }, true);
        step(prove);
        expect(step({ action: "complete" }).stage).toBe("DONE");
      }
    }
  }
});

function stateKey(state: ModelState): string {
  const wf = state.workflow;
  if (wf === null) return `${state.r1}|${state.r2}|null`;
  const checks = wf.acceptanceChecks
    .map((c) => `${c.id}:${c.status}:${c.evidence !== null}`)
    .join(",");
  return `${state.r1}|${state.r2}|${wf.stage}|${wf.ownerRunId}|${wf.satisfiedStages.join(",")}|${checks}`;
}

function assertCompletionSoundness(wf: ThreadWorkflowState | null): void {
  if (wf === null || wf.stage !== "DONE") return;
  assert.isTrue(wf.satisfiedStages.includes("FRAME"));
  assert.isTrue(wf.satisfiedStages.includes("EXPLORE"));
  assert.isTrue(wf.satisfiedStages.includes("PROVE"));
  if (!wf.planOnly) {
    assert.isTrue(wf.satisfiedStages.includes("BUILD"));
  }
  for (const check of wf.acceptanceChecks) {
    if (check.required) {
      assert.equal(check.status, "passed");
      assert.isTrue(check.evidence !== null && check.evidence.trim().length > 0);
    }
  }
}

it("bounded state-space check proves main-run ownership, child isolation, and completion soundness with zero counterexamples", () => {
  const MAX_DEPTH = 10;
  const initial: ModelState = { r1: "running", r2: "absent", workflow: null };
  const visited = new Set<string>([stateKey(initial)]);
  const queue: Array<{ readonly state: ModelState; readonly depth: number }> = [
    { state: initial, depth: 0 },
  ];

  let exploredStates = 0;
  let checkedTransitions = 0;
  let rejectedChildEvents = 0;
  let rejectedSupersededEvents = 0;

  while (queue.length > 0) {
    const current = queue.shift()!;
    exploredStates += 1;
    assertCompletionSoundness(current.state.workflow);

    const authority = deriveWorkflowAuthority(modelRuns(current.state));

    // Invariant I1: Child event NEVER succeeds from ANY reachable state.
    const childOp: ThreadWorkflowPhaseOperation =
      current.state.workflow === null
        ? nextMainOperation(null)
        : { action: "prove", evidence: [{ checkId: "c2", status: "passed", evidence: "child" }] };
    const childRes = decideThreadWorkflowState({
      current: current.state.workflow,
      operation: childOp,
      authority,
      actorRole: "child",
      actorRunId: authority.currentMainRunId ?? R1,
      now: FIXED_NOW,
    });
    checkedTransitions += 1;
    assert.isTrue(Result.isFailure(childRes), "I1 violated: child event mutated parent workflow");
    rejectedChildEvents += 1;

    // Invariant I2: Whenever R1 is interrupted or R2 is active, R1 NEVER advances parent.
    if (current.state.r1 === "interrupted" || current.state.r2 === "running") {
      const staleRes = decideThreadWorkflowState({
        current: current.state.workflow,
        operation: nextMainOperation(current.state.workflow),
        authority,
        actorRole: "main",
        actorRunId: R1,
        now: FIXED_NOW,
      });
      checkedTransitions += 1;
      assert.isTrue(
        Result.isFailure(staleRes),
        "I2 violated: superseded run R1 advanced parent workflow",
      );
      rejectedSupersededEvents += 1;
    }

    if (current.depth >= MAX_DEPTH) continue;

    const nextStates: Array<ModelState> = [];

    // Transition 1: R1 advances (while running)
    if (current.state.r1 === "running" && current.state.workflow?.stage !== "DONE") {
      const res = decideThreadWorkflowState({
        current: current.state.workflow,
        operation: nextMainOperation(current.state.workflow),
        authority,
        actorRole: "main",
        actorRunId: R1,
        now: FIXED_NOW,
      });
      checkedTransitions += 1;
      assert.isTrue(Result.isSuccess(res));
      if (Result.isSuccess(res)) {
        nextStates.push({ ...current.state, workflow: res.success });
      }
    }

    // Transition 2: R1 is interrupted (I3: workflow state survives verbatim)
    if (current.state.r1 === "running") {
      nextStates.push({ ...current.state, r1: "interrupted" });
    }

    // Transition 3: R2 reconnects after R1 interruption
    if (current.state.r1 === "interrupted" && current.state.r2 === "absent") {
      nextStates.push({ ...current.state, r2: "running" });
    }

    // Transition 4: R2 resumes/advances while active
    if (current.state.r2 === "running" && current.state.workflow?.stage !== "DONE") {
      const op =
        current.state.workflow !== null && current.state.workflow.ownerRunId !== R2
          ? ({ action: "resume" } as const)
          : nextMainOperation(current.state.workflow);
      const res = decideThreadWorkflowState({
        current: current.state.workflow,
        operation: op,
        authority,
        actorRole: "main",
        actorRunId: R2,
        now: FIXED_NOW,
      });
      checkedTransitions += 1;
      assert.isTrue(Result.isSuccess(res));
      if (Result.isSuccess(res)) {
        // I3: Resuming preserves scope, workers, and prior passing evidence.
        if (current.state.workflow !== null && op.action === "resume") {
          expect(res.success.scope).toBe(current.state.workflow.scope);
          expect(res.success.stage).toBe(current.state.workflow.stage);
          expect(res.success.workers).toEqual(current.state.workflow.workers);
          expect(res.success.acceptanceChecks).toEqual(current.state.workflow.acceptanceChecks);
        }
        nextStates.push({ ...current.state, workflow: res.success });
      }
    }

    for (const next of nextStates) {
      const key = stateKey(next);
      if (!visited.has(key)) {
        visited.add(key);
        queue.push({ state: next, depth: current.depth + 1 });
      }
    }
  }

  assert.isAbove(exploredStates, 20);
  assert.isAbove(checkedTransitions, 60);
  assert.isAbove(rejectedChildEvents, 20);
  assert.isAbove(rejectedSupersededEvents, 10);
});

it.effect(
  "exercises the main-run ownership invariant through the real T3 OrchestratorV2 entry point",
  () => {
    const instanceId = ProviderInstanceId.make("codex");
    const adapter = {
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
      openSession: () => Effect.die("No provider needed"),
    } as ProviderAdapter.ProviderAdapter["Service"];
    const layerDatabase = SqlitePersistence.layerMemory;
    const layer = Layer.mergeAll(
      NodeCrypto.layer,
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "workflow-invariant-e2e" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    );

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("thread:invariant-e2e");
      const now = yield* DateTime.now;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("inv-create"),
        threadId,
        projectId: ProjectId.make("project:inv"),
        title: "Invariant E2E",
        modelSelection: { instanceId, model: "gpt-5.1-codex" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const writeRun = (
        id: RunId,
        ordinal: number,
        status: OrchestrationV2Run["status"],
        type: "run.created" | "run.updated",
        eventId: string,
      ) =>
        sink.write({
          events: [
            {
              type,
              id: EventId.make(eventId),
              threadId,
              runId: id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id,
                threadId,
                ordinal,
                userMessageId: MessageId.make(`msg:${id}`),
                providerInstanceId: instanceId,
                providerThreadId: null,
                rootNodeId: null,
                modelSelection: { instanceId, model: "gpt-5.1-codex" },
                status,
                requestedAt: now,
                startedAt: now,
                completedAt: status === "running" ? null : now,
                activeAttemptId: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });

      yield* writeRun(R1, 1, "running", "run.created", "inv:r1-start");
      yield* orchestrator.dispatch({
        type: "thread.workflow-phase",
        commandId: CommandId.make("inv-frame"),
        threadId,
        actorRole: "main",
        actorRunId: R1,
        operation: nextMainOperation(null),
      });

      // Interrupt R1 — before R2 even connects, R1 must already be refused.
      yield* writeRun(R1, 1, "interrupted", "run.updated", "inv:r1-interrupt");
      const staleBeforeReconnect = yield* Effect.exit(
        orchestrator.dispatch({
          type: "thread.workflow-phase",
          commandId: CommandId.make("inv-r1-stale-1"),
          threadId,
          actorRole: "main",
          actorRunId: R1,
          operation: nextMainOperation((yield* projections.getThread(threadId)).workflowState!),
        }),
      );
      assert.isTrue(Exit.isFailure(staleBeforeReconnect));

      // Reconnect R2 — late child and late R1 both refused; R2 completes cleanly.
      yield* writeRun(R2, 2, "running", "run.created", "inv:r2-start");
      const lateChild = yield* Effect.exit(
        orchestrator.dispatch({
          type: "thread.workflow-phase",
          commandId: CommandId.make("inv-child"),
          threadId,
          actorRole: "child",
          actorRunId: R2,
          operation: {
            action: "explore",
            designDecision: "Child hijack",
            observations: ["Should never apply"],
          },
        }),
      );
      assert.isTrue(Exit.isFailure(lateChild));

      const lateR1 = yield* Effect.exit(
        orchestrator.dispatch({
          type: "thread.workflow-phase",
          commandId: CommandId.make("inv-r1-stale-2"),
          threadId,
          actorRole: "main",
          actorRunId: R1,
          operation: {
            action: "explore",
            designDecision: "Stale R1",
            observations: ["Should never apply"],
          },
        }),
      );
      assert.isTrue(Exit.isFailure(lateR1));

      assert.equal((yield* projections.getThread(threadId)).workflowState?.stage, "FRAME");

      // R2 drives remaining stages to DONE.
      let step = 0;
      while ((yield* projections.getThread(threadId)).workflowState?.stage !== "DONE") {
        step += 1;
        const current = (yield* projections.getThread(threadId)).workflowState!;
        yield* orchestrator.dispatch({
          type: "thread.workflow-phase",
          commandId: CommandId.make(`inv-r2-step-${step}`),
          threadId,
          actorRole: "main",
          actorRunId: R2,
          operation: nextMainOperation(current),
        });
      }
      const done = (yield* projections.getThread(threadId)).workflowState!;
      assert.equal(done.stage, "DONE");
      assert.equal(done.ownerRunId, R2);
      assertCompletionSoundness(done);
    }).pipe(Effect.provide(layer));
  },
);
