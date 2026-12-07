import { describe, expect, it } from "vite-plus/test";

import { summarizeT3ToolCalls, type T3ToolSummaryCall } from "./t3ToolSummary.ts";

function completed(input: unknown, output?: unknown): T3ToolSummaryCall {
  return { input, output, outcome: "completed" };
}

const handoffFailed = completed({}, { isError: true, structuredContent: {} });
const handoffUnfinished: T3ToolSummaryCall = {
  input: {},
  output: undefined,
  outcome: "unfinished",
};

describe("summarizeT3ToolCalls", () => {
  it("excludes failed and unfinished sends even if the provider reports completed", () => {
    const calls: T3ToolSummaryCall[] = [
      completed({ threadId: "success" }, { messageId: "ok", threadId: "success" }),
      completed(
        { threadId: "failed" },
        { isError: true, structuredContent: { threadId: "failed" } },
      ),
      completed({ threadId: "failed" }, [
        { type: "text", text: JSON.stringify({ _tag: "OrchestratorMcpFailure" }) },
      ]),
      { input: { threadId: "cancelled" }, output: undefined, outcome: "unfinished" },
    ];
    expect(summarizeT3ToolCalls("thread-send", calls)).toEqual({
      label: "Sent 1 message to 1 thread",
      failedCount: 2,
    });
    expect(summarizeT3ToolCalls("thread-send", [calls[1]!])).toEqual({
      label: "Tried to send 1 message to 1 thread",
      failedCount: 1,
    });
  });

  it.each([
    {
      calls: [completed({}, { worktreePath: "/w" })],
      label: "Handed off to 1 worktree",
    },
    {
      calls: [handoffFailed],
      label: "Tried to hand off to 1 worktree",
    },
    {
      calls: [handoffUnfinished],
      label: "Started a handoff to 1 worktree",
    },
    {
      calls: [handoffFailed, handoffUnfinished],
      label: "Started a handoff to 1 worktree",
    },
  ])("words a worktree handoff as $label", ({ calls, label }) => {
    expect(summarizeT3ToolCalls("worktree-handoff", calls).label).toBe(label);
  });

  it("summarizes project code graph queries", () => {
    expect(summarizeT3ToolCalls("project-code-query", [completed({}, { nodes: [] })])).toEqual({
      label: "Queried project code 1 time",
      failedCount: 0,
    });
  });

  it("does not confuse a child's failure or wait timeout with failure of the orchestration call", () => {
    const failedChild = { taskId: "task-1", status: "failed", summary: "command not found" };
    expect(
      summarizeT3ToolCalls("delegate", [completed({}, failedChild), completed({}, failedChild)]),
    ).toEqual({
      label: "Delegated 1 task",
      failedCount: 0,
    });
    expect(
      summarizeT3ToolCalls(
        "task-status",
        Array.from({ length: 4 }, () => completed({ taskId: "task-1" }, failedChild)),
      ).label,
    ).toBe("Checked task status 4 times");
    expect(
      summarizeT3ToolCalls("thread-wait", [
        completed({ threadId: "thread-1" }, { threadId: "thread-1", timedOut: true }),
      ]),
    ).toEqual({
      label: "Waited on 1 thread",
      failedCount: 0,
    });
  });
});
