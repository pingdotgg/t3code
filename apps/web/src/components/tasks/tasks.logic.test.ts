import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveTasks, parseTaskSpecPath, taskSpecPath, type TaskSpec } from "./tasks.logic";

const environmentId = "env-1" as EnvironmentId;

function rootThread(id: string, updatedAt: string): EnvironmentThreadShell {
  const lineage = {
    rootThreadId: ThreadId.make(id),
    parentThreadId: null,
    relationshipToParent: null,
  };
  return {
    environmentId,
    id: ThreadId.make(id),
    archivedAt: null,
    lineage,
    source: { lineage, creationSource: "web" },
    updatedAt,
    runtime: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
  } as unknown as EnvironmentThreadShell;
}

function specsFor(...paths: string[]): ReadonlyMap<string, TaskSpec> {
  return new Map(
    paths.map((path) => {
      const parsed = parseTaskSpecPath(path)!;
      return [threadKey({ environmentId, threadId: parsed.threadId }), parsed.spec];
    }),
  );
}

describe("task spec paths", () => {
  it("round-trips task and subtask paths", () => {
    const task = ThreadId.make("task");
    const subtask = ThreadId.make("sub");
    expect(parseTaskSpecPath(taskSpecPath(task, null))).toEqual({
      threadId: task,
      spec: { path: ".t3/specs/task.md", parentThreadId: null },
    });
    expect(parseTaskSpecPath(taskSpecPath(subtask, task))).toEqual({
      threadId: subtask,
      spec: { path: ".t3/specs/task/sub.md", parentThreadId: task },
    });
  });

  it("ignores other files", () => {
    expect(parseTaskSpecPath(".t3/specs/notes.txt")).toBeNull();
    expect(parseTaskSpecPath(".t3/specs/a/b/c.md")).toBeNull();
    expect(parseTaskSpecPath("specs/task.md")).toBeNull();
  });
});

describe("deriveTasks", () => {
  it("nests a subtask under its task and keeps threads without a spec out", () => {
    const tasks = deriveTasks(
      [
        rootThread("task", "2026-01-01T00:00:00.000Z"),
        rootThread("sub", "2026-01-02T00:00:00.000Z"),
        rootThread("plain", "2026-01-03T00:00:00.000Z"),
      ],
      specsFor(".t3/specs/task.md", ".t3/specs/task/sub.md"),
    );
    expect(tasks.map((task) => task.manager.id)).toEqual(["task"]);
    expect(tasks[0]!.subtasks.map((subtask) => subtask.manager.id)).toEqual(["sub"]);
    expect(tasks[0]!.updatedAt).toBe("2026-01-02T00:00:00.000Z");
  });

  it("shows a subtask as a task when its parent thread is gone", () => {
    const tasks = deriveTasks(
      [rootThread("sub", "2026-01-02T00:00:00.000Z")],
      specsFor(".t3/specs/task/sub.md"),
    );
    expect(tasks.map((task) => task.manager.id)).toEqual(["sub"]);
  });

  it("connects forks, and forks of forks, to the task", () => {
    const forkOf = (id: string, sourceId: string) => ({
      ...rootThread(id, "2026-01-01T00:00:00.000Z"),
      forkedFrom: { type: "run", threadId: ThreadId.make(sourceId) },
    });
    const tasks = deriveTasks(
      [
        rootThread("task", "2026-01-01T00:00:00.000Z"),
        forkOf("fork", "task"),
        forkOf("fork-of-fork", "fork"),
        forkOf("other", "plain"),
      ] as unknown as EnvironmentThreadShell[],
      specsFor(".t3/specs/task.md"),
    );
    expect(tasks[0]!.forks.map((fork) => fork.id)).toEqual(["fork", "fork-of-fork"]);
  });
});
