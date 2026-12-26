import * as NodeAssert from "node:assert/strict";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  evaluateTaskVerification,
  TASK_VERIFICATION_RECORDED_EVENT,
  TaskAgentId,
  TaskAgentRunId,
  TaskEventId,
  TaskId,
  TaskRank,
  taskWorkFingerprint,
  type Task,
  type TaskAgent,
  type TaskAgentRun,
} from "@t3tools/tasks-contracts/v1";
import { test } from "vite-plus/test";

import {
  humanVerificationTarget,
  showHumanReviewControls,
  verificationBadgePresentation,
  verificationEvidenceLine,
} from "./taskVerificationPresentation.ts";

const at = "2026-12-12T10:00:00.000Z";
const projectId = ProjectId.make("project-1");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

const task = (overrides: Partial<Task> = {}): Task => ({
  id: TaskId.make("task-1"),
  rank: TaskRank.make("0000000100000000"),
  projectId,
  title: "Ship check",
  description: "Verify output",
  output: "Done",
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
  createdAt: at,
  updatedAt: at,
  archivedAt: null,
  notBefore: null,
  triggerChangedAt: at,
  audience: "agent",
  kind: "task",
  ...overrides,
});

const worker: TaskAgent = {
  id: TaskAgentId.make("agent-1"),
  projectId,
  name: "Ops & Deploy",
  enabled: true,
  startStatuses: ["To Do"],
  startTags: ["ops-deploy"],
  startRunStatuses: [],
  config: { role: "Ops", modelSelection, instructions: "Work." },
  createdAt: at,
  updatedAt: at,
  archivedAt: null,
};

const run: TaskAgentRun = {
  id: TaskAgentRunId.make("run-1"),
  taskId: TaskId.make("task-1"),
  agentId: worker.id,
  threadId: ThreadId.make("thread-1"),
  modelSelection,
  status: "completed",
  startedAt: at,
  completedAt: at,
  triggerRunId: null,
  continuesRunId: null,
};

test("verification presentation binds human decisions to fresh targets and falls back on stale or missing evidence", () => {
  const currentTask = task();
  const missing = evaluateTaskVerification({
    task: currentTask,
    events: [],
    runs: [run],
    agents: [worker],
  });
  NodeAssert.equal(verificationBadgePresentation(missing.state)?.tone, "attention");
  NodeAssert.equal(verificationEvidenceLine(missing), null);
  NodeAssert.deepEqual(humanVerificationTarget(currentTask, missing), {
    kind: "task-output",
    ref: taskWorkFingerprint(currentTask),
  });
  NodeAssert.equal(
    showHumanReviewControls({
      status: currentTask.status,
      archivedAt: null,
      running: false,
      canMutate: true,
      summary: missing,
    }),
    true,
  );
  NodeAssert.equal(
    showHumanReviewControls({
      status: currentTask.status,
      archivedAt: null,
      running: true,
      canMutate: true,
      summary: missing,
    }),
    false,
    "controls hide while a worker is actively running",
  );

  const verified = evaluateTaskVerification({
    task: currentTask,
    events: [
      {
        id: TaskEventId.make("ev-1"),
        taskId: currentTask.id,
        kind: TASK_VERIFICATION_RECORDED_EVENT,
        payload: {
          mode: "deterministic",
          outcome: "passed",
          risk: "routine",
          target: { kind: "git-commit", ref: "c413422" },
          summary: "Green",
          checks: [{ name: "vitest", status: "passed" }],
          actor: { type: "agent-run", agentRunId: run.id },
          agentId: worker.id,
          workFingerprint: taskWorkFingerprint(currentTask),
        },
        createdAt: at,
      },
    ],
    runs: [run],
    agents: [worker],
  });
  NodeAssert.equal(verificationBadgePresentation(verified.state)?.tone, "verified");
  NodeAssert.equal(verificationEvidenceLine(verified), "commit c413422 · 1/1 checks passed");
  NodeAssert.deepEqual(humanVerificationTarget(currentTask, verified), {
    kind: "git-commit",
    ref: "c413422",
  });
  NodeAssert.equal(
    showHumanReviewControls({
      status: "Done",
      archivedAt: null,
      running: false,
      canMutate: true,
      summary: verified,
    }),
    false,
    "Done tasks hide approve/request-changes buttons",
  );
});
