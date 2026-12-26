import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { assert, test } from "vite-plus/test";

import { TaskAgentId, TaskAgentRunId, type TaskAgent, type TaskAgentRun } from "./agents.ts";
import {
  TASK_STATUS_CHANGED_EVENT,
  TASK_VERIFICATION_RECORDED_EVENT,
  TaskEventId,
  TaskId,
  TaskRank,
  type Task,
  type TaskEvent,
} from "./tasks.ts";
import {
  evaluateTaskVerification,
  findLegacyReviewTriggerMismatches,
  TaskVerificationPayload,
  taskWorkFingerprint,
} from "./verification.ts";

const t0 = "2026-12-12T09:00:00.000Z";
const t1 = "2026-12-12T09:05:00.000Z";
const t2 = "2026-12-12T09:10:00.000Z";
const t3 = "2026-12-12T09:15:00.000Z";

const projectId = ProjectId.make("project-1");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: TaskId.make("task-1"),
    rank: TaskRank.make("0000000100000000"),
    projectId,
    title: "Verify worker loop",
    description: "Ensure worker outputs carry verifiable evidence.",
    output: "Committed abc1234 and ran focused tests.",
    status: "To Verify",
    priority: null,
    createdBy: "agent",
    assigneeAgentRunId: null,
    sourceThreadId: null,
    sourceRunId: null,
    rootThreadId: null,
    parentTaskId: null,
    parentRunId: null,
    metadata: null,
    tags: ["ops-deploy"],
    createdAt: t0,
    updatedAt: t1,
    archivedAt: null,
    notBefore: null,
    triggerChangedAt: t1,
    audience: "agent",
    kind: "task",
    ...overrides,
  };
}

function makeAgent(id: string, name: string, overrides: Partial<TaskAgent> = {}): TaskAgent {
  return {
    id: TaskAgentId.make(id),
    projectId,
    name,
    enabled: true,
    startStatuses: ["To Do"],
    startTags: ["ops-deploy"],
    startRunStatuses: [],
    config: { role: name, modelSelection, instructions: "Work." },
    createdAt: t0,
    updatedAt: t0,
    archivedAt: null,
    ...overrides,
  };
}

function makeRun(id: string, agentId: string, overrides: Partial<TaskAgentRun> = {}): TaskAgentRun {
  return {
    id: TaskAgentRunId.make(id),
    taskId: TaskId.make("task-1"),
    agentId: TaskAgentId.make(agentId),
    threadId: ThreadId.make(`thread-${id}`),
    modelSelection,
    status: "completed",
    startedAt: t0,
    completedAt: t1,
    triggerRunId: null,
    continuesRunId: null,
    ...overrides,
  };
}

function verificationEvent(
  id: string,
  createdAt: string,
  payload: TaskVerificationPayload,
): TaskEvent {
  return {
    id: TaskEventId.make(id),
    taskId: TaskId.make("task-1"),
    kind: TASK_VERIFICATION_RECORDED_EVENT,
    payload,
    createdAt,
  };
}

test("verification payload requires a non-empty revision or artifact reference", () => {
  const decode = Schema.decodeUnknownResult(TaskVerificationPayload);
  assert.isTrue(
    Result.isFailure(
      decode({
        mode: "deterministic",
        outcome: "passed",
        target: { kind: "git-commit", ref: "   " },
        summary: "Passed",
        actor: { type: "person" },
      }),
    ),
  );
  assert.isTrue(
    Result.isSuccess(
      decode({
        mode: "deterministic",
        outcome: "passed",
        target: { kind: "git-commit", ref: "c413422546", label: "HEAD" },
        summary: "Focused tests passed",
        checks: [{ name: "vitest", status: "passed", command: "vp test run" }],
        actor: { type: "agent-run", agentRunId: "run-1" },
      }),
    ),
  );
});

test("simple routine task with fresh deterministic checks is verified and stays fresh on Done", () => {
  const task = makeTask();
  const worker = makeAgent("agent-dev", "Ops & Deploy");
  const run = makeRun("run-1", "agent-dev");
  const event = verificationEvent("ev-1", t1, {
    mode: "deterministic",
    outcome: "passed",
    risk: "routine",
    target: { kind: "git-commit", ref: "abc1234" },
    summary: "All focused checks passed.",
    checks: [
      { name: "unit tests", status: "passed", command: "vp test run" },
      { name: "typecheck", status: "passed", command: "vp run typecheck" },
    ],
    actor: { type: "agent-run", agentRunId: run.id },
    agentId: worker.id,
    subjectRunId: run.id,
    workFingerprint: taskWorkFingerprint(task),
    taskTriggerChangedAt: task.triggerChangedAt,
  });

  const inReview = evaluateTaskVerification({
    task,
    events: [event],
    runs: [run],
    agents: [worker],
  });
  assert.equal(inReview.state, "verified-deterministic");
  assert.isFalse(inReview.stale);
  assert.equal(inReview.latest?.checkCounts.passed, 2);
  assert.match(inReview.reason, /Deterministic checks passed \(2\/2 passed\) on commit abc1234/);
  assert.match(inReview.nextAction, /Approve & mark Done/);

  const done = evaluateTaskVerification({
    task: { ...task, status: "Done", updatedAt: t2, triggerChangedAt: t2 },
    events: [
      event,
      {
        id: TaskEventId.make("ev-status"),
        taskId: task.id,
        kind: TASK_STATUS_CHANGED_EVENT,
        payload: { from: "To Verify", to: "Done", actor: { type: "person" } },
        createdAt: t2,
      },
    ],
    runs: [run],
    agents: [worker],
  });
  assert.equal(done.state, "verified-deterministic");
  assert.isFalse(done.stale, "closing To Verify -> Done does not invalidate verified content");
});

test("risky task separates self-check, deterministic checks, downgraded self-claim, and independent review", () => {
  const task = makeTask();
  const worker = makeAgent("agent-dev", "Architect & Structure");
  const reviewer = makeAgent("agent-rev", "Reviewer & Shipper", {
    startStatuses: ["To Verify"],
    startTags: ["auto-ship"],
  });
  const devRun = makeRun("run-dev", "agent-dev", { startedAt: t0, completedAt: t1 });
  const fp = taskWorkFingerprint(task);

  // Self-claimed independent review by the same worker is defensively downgraded to self-check.
  const selfClaimed = evaluateTaskVerification({
    task,
    events: [
      verificationEvent("ev-self", t1, {
        mode: "independent-review",
        outcome: "passed",
        risk: "risky",
        target: { kind: "git-commit", ref: "def5678" },
        summary: "Looks good to me.",
        actor: { type: "agent-run", agentRunId: devRun.id },
        agentId: worker.id,
        subjectRunId: devRun.id,
        workFingerprint: fp,
      }),
    ],
    runs: [devRun],
    agents: [worker, reviewer],
  });
  assert.equal(selfClaimed.state, "self-check-only");
  assert.isTrue(selfClaimed.latest?.downgradedFromIndependent);
  assert.equal(selfClaimed.latest?.effectiveMode, "self-check");
  assert.match(selfClaimed.reason, /self-claimed independent review treated as self-check/);
  assert.match(selfClaimed.nextAction, /no automatic paid review was started/);

  // Deterministic checks on risky work still require independent review or human approval.
  const deterministicRisky = evaluateTaskVerification({
    task,
    events: [
      verificationEvent("ev-det", t1, {
        mode: "deterministic",
        outcome: "passed",
        risk: "risky",
        target: { kind: "git-commit", ref: "def5678" },
        summary: "Unit tests passed.",
        checks: [{ name: "vitest", status: "passed" }],
        actor: { type: "agent-run", agentRunId: devRun.id },
        agentId: worker.id,
        subjectRunId: devRun.id,
        workFingerprint: fp,
      }),
    ],
    runs: [devRun],
    agents: [worker, reviewer],
  });
  assert.equal(deterministicRisky.state, "needs-independent-review");
  assert.isTrue(deterministicRisky.hasSupportingDeterministicPass);
  assert.match(deterministicRisky.reason, /risky task still needs an independent review or human/);

  // Independent review by a distinct agent satisfies risky work.
  const revRun = makeRun("run-rev", "agent-rev", { startedAt: t1, completedAt: t2 });
  const independent = evaluateTaskVerification({
    task,
    events: [
      verificationEvent("ev-det", t1, {
        mode: "deterministic",
        outcome: "passed",
        risk: "risky",
        target: { kind: "git-commit", ref: "def5678" },
        summary: "Unit tests passed.",
        checks: [{ name: "vitest", status: "passed" }],
        actor: { type: "agent-run", agentRunId: devRun.id },
        agentId: worker.id,
        subjectRunId: devRun.id,
        workFingerprint: fp,
      }),
      verificationEvent("ev-rev", t2, {
        mode: "independent-review",
        outcome: "passed",
        risk: "risky",
        target: { kind: "git-commit", ref: "def5678" },
        summary: "Verified migration safety and edge cases.",
        actor: { type: "agent-run", agentRunId: revRun.id },
        agentId: reviewer.id,
        subjectRunId: devRun.id,
        workFingerprint: fp,
      }),
    ],
    runs: [devRun, revRun],
    agents: [worker, reviewer],
  });
  assert.equal(independent.state, "verified-independent");
  assert.isFalse(independent.stale);
  assert.isTrue(independent.hasSupportingDeterministicPass);
  assert.match(
    independent.reason,
    /Independently reviewed by Reviewer & Shipper on commit def5678/,
  );
});

test("failed verification names failing checks and concrete fix action", () => {
  const task = makeTask();
  const worker = makeAgent("agent-dev", "Ops & Deploy");
  const run = makeRun("run-1", "agent-dev");
  const summary = evaluateTaskVerification({
    task,
    events: [
      verificationEvent("ev-fail", t1, {
        mode: "deterministic",
        outcome: "failed",
        target: { kind: "artifact", ref: "dist/Cue.dmg" },
        summary: "Code signing check failed.",
        checks: [
          { name: "build", status: "passed" },
          { name: "codesign", status: "failed", detail: "Missing notary ticket" },
        ],
        actor: { type: "agent-run", agentRunId: run.id },
        agentId: worker.id,
        workFingerprint: taskWorkFingerprint(task),
      }),
    ],
    runs: [run],
    agents: [worker],
  });
  assert.equal(summary.state, "failed");
  assert.equal(summary.latest?.checkCounts.failed, 1);
  assert.match(summary.reason, /Verification failed on artifact dist\/Cue\.dmg \(codesign\)/);
  assert.match(summary.nextAction, /Fix the failed check/);
});

test("missing evidence distinguishes self-reported output and surfaces legacy Needs Review mismatch", () => {
  const legacyReviewer = makeAgent("agent:cue:sol-shipper", "Reviewer & Shipper", {
    startStatuses: ["Needs Review"],
    startTags: ["auto-ship"],
  });
  const unreviewedAutoShip = makeTask({
    tags: ["auto-ship"],
    output: "Opened PR #42 and tests passed.",
  });
  const devRun = makeRun("run-dev", "agent-dev");

  const mismatches = findLegacyReviewTriggerMismatches({
    task: unreviewedAutoShip,
    agents: [legacyReviewer],
    runs: [devRun],
    workflowVersion: 2,
  });
  assert.deepStrictEqual(mismatches, [
    {
      agentId: legacyReviewer.id,
      agentName: "Reviewer & Shipper",
      alreadyRanOnTask: false,
    },
  ]);

  const missingUnreviewed = evaluateTaskVerification({
    task: unreviewedAutoShip,
    events: [],
    runs: [devRun],
    agents: [legacyReviewer],
    workflowVersion: 2,
  });
  assert.equal(missingUnreviewed.state, "missing-evidence");
  assert.isTrue(missingUnreviewed.hasUnstructuredOutputOnly);
  assert.match(missingUnreviewed.reason, /legacy "Needs Review" instead of "To Verify"/);
  assert.match(missingUnreviewed.reason, /no automatic review started/);

  // Historical auto-ship task where Reviewer & Shipper itself ran from Needs Review -> To Verify.
  const shipperRun = makeRun("run-ship", "agent:cue:sol-shipper");
  const historicalShipper = evaluateTaskVerification({
    task: unreviewedAutoShip,
    events: [],
    runs: [shipperRun],
    agents: [legacyReviewer],
    workflowVersion: 2,
  });
  assert.equal(historicalShipper.state, "missing-evidence");
  assert.equal(historicalShipper.legacyTriggerMismatches[0]?.alreadyRanOnTask, true);
  assert.match(historicalShipper.reason, /No automatic re-run was started/);
});

test("later edit, newer worker run, or reopen marks previous verification stale", () => {
  const original = makeTask();
  const worker = makeAgent("agent-dev", "Ops & Deploy");
  const run1 = makeRun("run-1", "agent-dev", { startedAt: t0, completedAt: t1 });
  const verified = verificationEvent("ev-1", t1, {
    mode: "deterministic",
    outcome: "passed",
    target: { kind: "git-commit", ref: "abc1234" },
    summary: "Checks passed.",
    checks: [{ name: "tests", status: "passed" }],
    actor: { type: "agent-run", agentRunId: run1.id },
    agentId: worker.id,
    subjectRunId: run1.id,
    workFingerprint: taskWorkFingerprint(original),
  });

  // 1. Later description or output edit -> work-changed
  const edited = evaluateTaskVerification({
    task: { ...original, description: "Updated acceptance criteria.", updatedAt: t2 },
    events: [verified],
    runs: [run1],
    agents: [worker],
  });
  assert.equal(edited.state, "stale");
  assert.isTrue(edited.stale);
  assert.equal(edited.staleReason, "work-changed");

  // 2. Newer worker run -> newer-run
  const run2 = makeRun("run-2", "agent-dev", { startedAt: t2, completedAt: t3 });
  const rerun = evaluateTaskVerification({
    task: original,
    events: [verified],
    runs: [run1, run2],
    agents: [worker],
  });
  assert.equal(rerun.state, "stale");
  assert.equal(rerun.staleReason, "newer-run");

  // 3. Reopened to To Do -> reopened
  const reopened = evaluateTaskVerification({
    task: { ...original, status: "To Do", updatedAt: t2 },
    events: [
      verified,
      {
        id: TaskEventId.make("ev-reopen"),
        taskId: original.id,
        kind: TASK_STATUS_CHANGED_EVENT,
        payload: { from: "To Verify", to: "To Do", actor: { type: "person" } },
        createdAt: t2,
      },
    ],
    runs: [run1],
    agents: [worker],
  });
  assert.equal(reopened.state, "stale");
  assert.equal(reopened.staleReason, "reopened");
});

test("human-only decision stays pending until a person records human-decision approval", () => {
  const task = makeTask();
  const worker = makeAgent("agent-scout", "Follow-Up & Scout");
  const run = makeRun("run-1", "agent-scout");
  const fp = taskWorkFingerprint(task);

  const waiting = evaluateTaskVerification({
    task,
    events: [
      verificationEvent("ev-human-wait", t1, {
        mode: "self-check",
        outcome: "needs-human",
        target: {
          kind: "pull-request",
          ref: "https://github.com/org/repo/pull/77",
          label: "PR #77",
        },
        summary: "Confirm pricing copy before publishing.",
        actor: { type: "agent-run", agentRunId: run.id },
        agentId: worker.id,
        workFingerprint: fp,
      }),
    ],
    runs: [run],
    agents: [worker],
  });
  assert.equal(waiting.state, "needs-human");
  assert.match(waiting.reason, /Human decision required on PR #77/);

  const changes = evaluateTaskVerification({
    task: { ...task, status: "To Do", updatedAt: t2 },
    events: [
      verificationEvent("ev-changes", t1, {
        mode: "human-decision",
        outcome: "failed",
        target: { kind: "task-output", ref: fp },
        summary: "Requested changes in Tasks.",
        actor: { type: "person" },
        workFingerprint: fp,
      }),
      {
        id: TaskEventId.make("ev-return"),
        taskId: task.id,
        kind: TASK_STATUS_CHANGED_EVENT,
        payload: { from: "To Verify", to: "To Do", actor: { type: "person" } },
        createdAt: t2,
      },
    ],
    runs: [run],
    agents: [worker],
  });
  assert.equal(changes.state, "failed");
  assert.isFalse(changes.stale);

  const approved = evaluateTaskVerification({
    task: { ...task, status: "Done", updatedAt: t2 },
    events: [
      verificationEvent("ev-human-wait", t1, {
        mode: "self-check",
        outcome: "needs-human",
        target: {
          kind: "pull-request",
          ref: "https://github.com/org/repo/pull/77",
          label: "PR #77",
        },
        summary: "Confirm pricing copy before publishing.",
        actor: { type: "agent-run", agentRunId: run.id },
        agentId: worker.id,
        workFingerprint: fp,
      }),
      verificationEvent("ev-human-ok", t2, {
        mode: "human-decision",
        outcome: "passed",
        target: {
          kind: "pull-request",
          ref: "https://github.com/org/repo/pull/77",
          label: "PR #77",
        },
        summary: "Approved pricing copy.",
        actor: { type: "person" },
        workFingerprint: fp,
      }),
    ],
    runs: [run],
    agents: [worker],
  });
  assert.equal(approved.state, "verified-human");
  assert.isFalse(approved.stale);
});
