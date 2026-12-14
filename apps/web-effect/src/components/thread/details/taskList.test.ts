import { PlanId, NodeId, RunId, type OrchestrationV2Run } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { projection, run } from "../../../services/ThreadProjection.test-fixtures.ts";
import { findLatestTaskList } from "./taskList.ts";

const threadId = "thread-tasks";
const runId = RunId.make("todo-run");
const plan = {
  id: PlanId.make("todo-plan"),
  threadId: projection(threadId).thread.id,
  runId,
  nodeId: NodeId.make("todo-node"),
  kind: "todo_list" as const,
  status: "active" as const,
  steps: [
    { id: "1", text: "Say hello", status: "completed" as const },
    { id: "2", text: "Count to three", status: "running" as const },
    { id: "3", text: "Name a color", status: "pending" as const },
  ],
};
const statusesOf = (runs: ReadonlyArray<OrchestrationV2Run>, reportedByRunId?: RunId) =>
  findLatestTaskList(
    projection(threadId, {
      runs,
      plans: [reportedByRunId === undefined ? plan : { ...plan, reportedByRunId }],
    }),
  )?.steps.map((step) => step.status);
const todoRun = (status: OrchestrationV2Run["status"]) =>
  run(threadId, runId, 1, status, "todo-user");
const laterRun = run(threadId, "todo-later-run", 2, "running", "later-user");

describe("findLatestTaskList", () => {
  it("keeps the running step while its run is active", () => {
    expect(statusesOf([todoRun("running")])).toEqual(["completed", "running", "pending"]);
  });

  it("stops showing a step as running once its run has ended", () => {
    expect(statusesOf([todoRun("completed")])).toEqual(["completed", "pending", "pending"]);
    expect(statusesOf([todoRun("interrupted")])).toEqual(["completed", "pending", "pending"]);
  });

  it("follows the run that reported the list, and old servers' lists while any run works", () => {
    const runs = [todoRun("completed"), laterRun];
    expect(statusesOf(runs, laterRun.id)).toEqual(["completed", "running", "pending"]);
    expect(statusesOf(runs, runId)).toEqual(["completed", "pending", "pending"]);
    expect(statusesOf(runs)).toEqual(["completed", "running", "pending"]);
  });
});
