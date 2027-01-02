import { describe, expect, it } from "vite-plus/test";

import { summarizeT3ToolCalls, type T3ToolSummaryCall } from "./t3ToolSummary.ts";

function completed(input: unknown, output?: unknown): T3ToolSummaryCall {
  return { input, output, outcome: "completed" };
}

describe("summarizeT3ToolCalls", () => {
  it("counts each pull request once across comment pages without merging repositories", () => {
    const pr = { repository: "acme/app", number: 42, include: ["comments"] };
    const calls = [
      completed(pr),
      completed({ ...pr, number: 43 }),
      completed({ ...pr, cursor: "next" }),
      completed({ ...pr, repository: "acme/docs" }),
      completed({ ...pr, cursor: "last" }, { isError: true }),
    ];
    expect(summarizeT3ToolCalls("read-pr", calls)).toEqual({
      label: "Read 3 pull requests",
      failedCount: 1,
    });
  });

  it("groups pages of the branch PR within each environment when results are compact", () => {
    expect(
      summarizeT3ToolCalls("read-pr", [
        completed({ include: ["diff"] }),
        completed({ cursor: "next" }),
        completed({ environmentId: "remote" }),
      ]).label,
    ).toBe("Read 2 pull requests");
  });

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
      completed(
        { threadId: "failed" },
        {
          structuredContent: {},
          content: [{ type: "text", text: JSON.stringify({ _tag: "OrchestratorMcpFailure" }) }],
        },
      ),
      { input: { threadId: "cancelled" }, output: undefined, outcome: "unfinished" },
    ];
    expect(summarizeT3ToolCalls("thread-send", calls)).toEqual({
      label: "Sent 1 message to 1 thread",
      failedCount: 3,
    });
    expect(summarizeT3ToolCalls("thread-send", [calls[1]!])).toEqual({
      label: "Tried to send 1 message to 1 thread",
      failedCount: 1,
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
