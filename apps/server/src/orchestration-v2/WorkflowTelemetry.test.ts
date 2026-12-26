import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ThreadWorkflowState,
  threadWorkflowSummary,
  type ThreadWorkflowPhaseOperation,
} from "@t3tools/contracts/workflow";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { decideThreadWorkflowState } from "./ThreadWorkflowDecider.ts";
import { projectWorkflowTelemetry, workflowTaskId } from "./WorkflowTelemetry.ts";

const decodeState = Schema.decodeUnknownSync(ThreadWorkflowState);
const now = DateTime.makeUnsafe("2026-12-12T10:00:00Z");
const main = RunId.make("main");
const instanceId = ProviderInstanceId.make("codex");
const task: OrchestrationV2Subagent = {
  id: NodeId.make("worker-a"),
  threadId: ThreadId.make("parent"),
  runId: main,
  parentNodeId: NodeId.make("root"),
  origin: "app_owned",
  workerRole: "review",
  workerDecision: {
    source: "jev",
    selector: "candidate",
    thinking: "medium",
    spawnModel: "recommended",
    quota: "available",
  },
  createdBy: "agent",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: instanceId,
  providerThreadId: null,
  childThreadId: ThreadId.make("child"),
  nativeTaskRef: null,
  prompt: "Act as the review sub-agent for this task.\n\nReview",
  title: "Aster",
  model: "requested",
  modelSelection: {
    instanceId,
    model: "requested",
    options: [{ id: "reasoningEffort", value: "medium" }],
  },
  status: "running",
  result: null,
  startedAt: now,
  completedAt: null,
  updatedAt: now,
};
const turn: OrchestrationV2ProviderTurn = {
  id: ProviderTurnId.make("child-turn"),
  providerThreadId: ProviderThreadId.make("child-session"),
  nodeId: task.id,
  runAttemptId: null,
  nativeTurnRef: null,
  ordinal: 1,
  status: "completed",
  startedAt: now,
  completedAt: now,
  model: "actual",
  turnTokenUsage: {
    usageScope: "main_agent",
    usageStatus: "complete",
    hasSubagents: true,
    inputTokens: 30,
    outputTokens: 7,
    otherUsage: { inputTokens: 400, outputTokens: 500 },
  },
};

function phase(
  current: ThreadWorkflowState | null,
  operation: ThreadWorkflowPhaseOperation,
  actorRunId = main,
) {
  const result = decideThreadWorkflowState({
    current,
    operation,
    actorRole: "main",
    actorRunId,
    now,
    authority: { currentMainRunId: actorRunId, inactiveRunIds: new Set(), hasRuns: true },
  });
  if (Result.isFailure(result)) throw new Error(result.failure);
  return result.success;
}
const framed = phase(null, {
  action: "frame",
  outcome: "Telemetry",
  scope: "server",
  acceptanceChecks: [{ id: "proof", description: "Review", owner: task.id }],
});

it("charges the original fork and tagged follow-ups but not independent child prompts", () => {
  const followUp = NodeId.make("next");
  expect(workflowTaskId({ ordinal: 1 }, task.id)).toBe(task.id);
  expect(workflowTaskId({ ordinal: 2 }, task.id)).toBeUndefined();
  expect(workflowTaskId({ ordinal: 2, delegatedTaskId: followUp }, task.id)).toBe(followUp);
  expect(workflowTaskId(undefined, task.id)).toBeUndefined();
});

it("keeps executions distinct across block, resume and handoff without promoting a selection", () => {
  let state = projectWorkflowTelemetry(framed, task);
  expect(state.workers[0]).toMatchObject({
    selectedModel: "requested",
    selectedEffort: "medium",
    role: "review",
  });
  expect(state.workers[0]?.executedModel).toBeUndefined();
  state = phase(state, { action: "block", reason: "pending", resumeCondition: "reply" });
  state = projectWorkflowTelemetry(state, task, turn);
  state = projectWorkflowTelemetry(state, {
    ...task,
    origin: "provider_native",
    id: NodeId.make("worker-b"),
    model: null,
  });
  expect(state.stage).toBe("BLOCKED");
  const resumed = phase(state, { action: "resume" }, RunId.make("successor"));
  const decoded = decodeState(JSON.parse(JSON.stringify(resumed)));
  expect(decoded.workers).toHaveLength(2);
  expect(decoded.workers[0]?.workerDecision).toEqual(task.workerDecision);
  expect(decoded.workers[0]?.executedModel).toBe("actual");
  expect(threadWorkflowSummary(decoded)?.workerUsage).toEqual({
    usageStatus: "partial",
    inputTokens: 30,
    outputTokens: 7,
  });
});

it("records remote completion without inventing usage or reusing the selected model", () => {
  const remote = {
    ...task,
    childThreadId: null,
    remoteChild: {
      environmentId: EnvironmentId.make("remote"),
      threadId: ThreadId.make("remote-child"),
      label: "Remote",
    },
  };
  const pending = projectWorkflowTelemetry(framed, remote);
  const done = projectWorkflowTelemetry(pending, {
    ...remote,
    status: "completed",
    executedModel: "reported",
  });
  expect(done.workers).toHaveLength(1);
  expect(done.workers[0]).toMatchObject({
    status: "completed",
    selectedModel: "requested",
    executedModel: "reported",
    usage: { usageStatus: "unavailable" },
  });
  expect(done.workers[0]?.delegationContext).toBeUndefined();
});

it("preserves only reported effort and keeps local tool-output evidence separate from usage", () => {
  const running = projectWorkflowTelemetry(framed, task, { ...turn, reasoningEffort: "low" });
  expect(running.workers[0]).toMatchObject({ selectedEffort: "medium", executedEffort: "low" });
  const done = {
    ...task,
    status: "completed",
    result: "Résumé",
    workerToolOutputBytes: 900,
  } as const;
  const saved = projectWorkflowTelemetry(running, done);
  expect(saved.workers[0]).toMatchObject({
    executedModel: "actual",
    executedEffort: "low",
    delegationContext: { toolBytes: 900, handoffBytes: Buffer.byteLength(task.prompt) + 8 },
    usage: { inputTokens: 30, outputTokens: 7 },
  });
  expect(projectWorkflowTelemetry(saved, done)).toEqual(saved);
  expect(
    projectWorkflowTelemetry(saved, done, { ...turn, model: "rerouted" }).workers[0]
      ?.executedEffort,
  ).toBeUndefined();
  for (const unmeasured of [
    { ...done, result: null },
    { ...done, status: "failed" as const },
    { ...done, workerToolOutputBytes: 0 },
    { ...done, origin: "provider_native" as const },
  ]) {
    expect(
      projectWorkflowTelemetry(framed, unmeasured, turn).workers[0]?.delegationContext,
    ).toBeUndefined();
  }
});

it("replaces turn snapshots, excludes compaction and marks bounded totals partial", () => {
  let state = projectWorkflowTelemetry(framed, task, turn);
  state = projectWorkflowTelemetry(state, task, turn);
  state = projectWorkflowTelemetry(state, task, {
    ...turn,
    turnTokenUsage: {
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: false,
      inputTokens: 12,
      outputTokens: 5,
    },
  });
  state = projectWorkflowTelemetry(state, undefined, {
    ...turn,
    id: ProviderTurnId.make("parent-turn"),
  });
  expect(threadWorkflowSummary(state)).toMatchObject({
    steeringUsage: { usageStatus: "complete", inputTokens: 30, outputTokens: 7 },
    workerUsage: { usageStatus: "complete", inputTokens: 12, outputTokens: 5 },
  });
  for (let i = 0; i < 150; i++) {
    state = projectWorkflowTelemetry(
      state,
      { ...task, status: "completed", id: NodeId.make("worker-" + i) },
      { ...turn, id: ProviderTurnId.make("turn-" + i) },
    );
  }
  expect(state.workers.length).toBe(32);
  expect(state.workers.find((worker) => worker.workerId === task.id)?.status).toBe("active");
  expect(threadWorkflowSummary(state)?.workerUsage?.inputTokens).toBe(12 + 126 * 30);
  expect(state.usageTurns).toHaveLength(128);
  expect(threadWorkflowSummary(state)?.workerUsage?.usageStatus).toBe("partial");
});

it("flags incomplete execution history even if all retained handoffs were measured", () => {
  let state = framed;
  for (let i = 0; i < 33; i++) {
    state = projectWorkflowTelemetry(state, {
      ...task,
      id: NodeId.make("completed-" + i),
      status: "completed",
      result: "report",
      workerToolOutputBytes: i === 0 ? 400_000 : 500,
    });
  }
  const summary = threadWorkflowSummary(state);
  expect(summary?.executions).toHaveLength(32);
  expect(summary?.executions?.every((worker) => worker.delegationContext?.toolBytes === 500)).toBe(
    true,
  );
  expect(summary?.usageTruncated).toBe(true);
});

it("clears old evidence and workers on a changed task", () => {
  const next = phase(projectWorkflowTelemetry(framed, task, turn), {
    action: "frame",
    scope: "another task",
    outcome: "Another outcome",
    acceptanceChecks: [{ id: "next", description: "Next check" }],
  });
  expect(next.workers).toEqual([]);
  expect(next.usageTurns).toBeUndefined();
});
