import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { TaskTotals } from "@t3tools/shared/usageMerge";
import { describe, expect, it } from "vite-plus/test";

import { tasksByProject } from "./usageBreakdown";

describe("tasksByProject", () => {
  it("keeps project identities separate, ranks projects by metric and tasks by last turn completion", () => {
    const task = (
      id: string,
      projectId: string,
      costUsd: number,
      totalTokens: number,
      environmentId = "local",
    ): TaskTotals => ({
      environmentId: EnvironmentId.make(environmentId),
      environmentLabel: environmentId,
      task: {
        threadId: ThreadId.make(id),
        title: id,
        projectId: ProjectId.make(projectId),
        projectTitle: "Same name",
        lastTurnCompletedAt: id === "b" ? "2026-12-15T09:00:00Z" : "2026-12-14T09:00:00Z",
      },
      costUsd,
      totalTokens,
      records: 1,
      unpricedRecords: 0,
    });
    const tasks = [
      task("a", "project-1", 3, 30),
      task("b", "project-1", 1, 100),
      task("c", "project-2", 2, 10),
      task("d", "project-1", 5, 5, "remote"),
    ];
    const cost = tasksByProject(tasks, "cost");
    expect(cost.map((project) => project.costUsd)).toEqual([5, 4, 2]);
    expect(cost[1]?.tasks.map((entry) => entry.task?.title)).toEqual(["b", "a"]);
    const tokens = tasksByProject(tasks, "tokens");
    expect(tokens.map((project) => project.totalTokens)).toEqual([130, 10, 5]);
    expect(tokens[0]?.tasks.map((entry) => entry.task?.title)).toEqual(["b", "a"]);
    const unfinished = {
      ...tasks[0]!,
      task: {
        ...tasks[0]!.task!,
        threadId: ThreadId.make("unfinished"),
        lastTurnCompletedAt: null,
      },
    };
    const missingTimestamp = {
      ...unfinished,
      task: {
        ...unfinished.task,
        threadId: ThreadId.make("legacy"),
        lastTurnCompletedAt: undefined,
      },
    };
    expect(
      tasksByProject([unfinished, missingTimestamp, tasks[0]!], "cost")[0]?.tasks.map(
        (entry) => entry.task?.threadId,
      ),
    ).toEqual(["a", "legacy", "unfinished"]);
    const unmatched = { ...tasks[0]!, task: null, unpricedRecords: 1 };
    expect(tasksByProject([unmatched], "cost")[0]).toMatchObject({
      projectTitle: null,
      costUsd: 3,
      unpricedRecords: 1,
    });
  });
});
