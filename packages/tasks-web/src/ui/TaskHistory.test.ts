import * as NodeAssert from "node:assert/strict";
import {
  TASK_STATUS_CHANGED_EVENT,
  TASK_UNARCHIVED_EVENT,
  TASK_VERIFICATION_RECORDED_EVENT,
  type TaskEvent,
} from "@t3tools/tasks-contracts/v1";
import { test } from "vite-plus/test";

import { taskHistoryEntries } from "./TaskHistory.tsx";

const event = (id: string, kind: string, payload: unknown) =>
  ({ id, taskId: "task-1", kind, payload, createdAt: "2026-10-07T10:00:00.000Z" }) as TaskEvent;

test("history names the agent of a run and keeps only readable history events", () => {
  const entries = taskHistoryEntries(
    [
      event("e4", TASK_UNARCHIVED_EVENT, { actor: { type: "server" } }),
      event("e3", TASK_STATUS_CHANGED_EVENT, {
        from: "In Progress",
        to: "Needs Review",
        actor: { type: "agent-run", agentRunId: "run-1" },
      }),
      event("e2", TASK_STATUS_CHANGED_EVENT, {
        from: "To Do",
        to: "In Progress",
        actor: { type: "agent-run", agentRunId: "run-unknown" },
      }),
      event("e1", TASK_STATUS_CHANGED_EVENT, { from: "To Do" }),
      event("e0", "task.agent-started", { agentRunId: "run-1" }),
    ],
    (runId) => (runId === "run-1" ? "Developer" : null),
  );
  NodeAssert.deepEqual(
    entries.map(({ id, title, actor, reason }) => ({ id, title, actor, reason })),
    [
      { id: "e4", title: "Unarchived", actor: "Server", reason: null },
      { id: "e3", title: "In Progress → Needs Review", actor: "Developer", reason: null },
      { id: "e2", title: "To Do → In Progress", actor: "Worker run", reason: null },
    ],
  );
});

test("history explains why an agent did not start", () => {
  const entries = taskHistoryEntries(
    [
      event("e2", "task.no-matching-agent", {
        reason: 'No enabled worker starts on "To Do" with these tags, so this task will wait.',
      }),
      event("e1", "task.agent-not-started", {
        agentId: "agent-1",
        agentName: "Developer",
        reason: "Developer didn't start: the chat that changed this task has fewer permissions.",
      }),
    ],
    () => null,
  );
  NodeAssert.deepEqual(
    entries.map(({ title, actor }) => ({ title, actor })),
    [
      { title: "No worker will pick this up", actor: "Server" },
      { title: "Didn't start", actor: "Developer" },
    ],
  );
});

test("history shows verification evidence with mode, target, checks, and actor", () => {
  const entries = taskHistoryEntries(
    [
      event("e4", TASK_VERIFICATION_RECORDED_EVENT, {
        mode: "human-decision",
        outcome: "passed",
        target: { kind: "git-commit", ref: "abc1234" },
        summary: "Approved in Tasks.",
        actor: { type: "person" },
      }),
      event("e3", TASK_VERIFICATION_RECORDED_EVENT, {
        mode: "independent-review",
        outcome: "failed",
        target: {
          kind: "pull-request",
          ref: "https://github.com/org/repo/pull/42",
          label: "PR #42",
        },
        summary: "Missing stale check.",
        checks: [{ name: "stale-edit", status: "failed" }],
        actor: { type: "agent-run", agentRunId: "run-rev" },
      }),
      event("e2", TASK_VERIFICATION_RECORDED_EVENT, {
        mode: "deterministic",
        outcome: "passed",
        target: { kind: "git-commit", ref: "abc1234" },
        summary: "Focused suite green.",
        checks: [
          { name: "vitest", status: "passed" },
          { name: "typecheck", status: "passed" },
        ],
        actor: { type: "agent-run", agentRunId: "run-dev" },
      }),
      event("e1", TASK_VERIFICATION_RECORDED_EVENT, {
        mode: "self-check",
        outcome: "needs-human",
        target: { kind: "artifact", ref: "dist/Cue.dmg" },
        summary: "Confirm release notes before publish.",
        actor: { type: "agent-run", agentRunId: "run-dev" },
      }),
    ],
    (runId) =>
      runId === "run-rev" ? "Reviewer & Shipper" : runId === "run-dev" ? "Ops & Deploy" : null,
  );
  NodeAssert.deepEqual(
    entries.map(({ id, title, actor, reason }) => ({ id, title, actor, reason })),
    [
      {
        id: "e4",
        title: "Verified · Human decision (commit abc1234)",
        actor: "Person",
        reason: "Approved in Tasks.",
      },
      {
        id: "e3",
        title:
          "Verification failed · Independent review (PR #42 (PR https://github.com/org/repo/pull/42))",
        actor: "Reviewer & Shipper",
        reason: "0/1 checks passed (failed: stale-edit) · Missing stale check.",
      },
      {
        id: "e2",
        title: "Verified · Deterministic (commit abc1234)",
        actor: "Ops & Deploy",
        reason: "2/2 checks passed · Focused suite green.",
      },
      {
        id: "e1",
        title: "Needs human decision · Self-check (artifact dist/Cue.dmg)",
        actor: "Ops & Deploy",
        reason: "Confirm release notes before publish.",
      },
    ],
  );
});
