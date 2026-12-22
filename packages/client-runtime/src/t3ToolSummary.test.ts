import { describe, expect, it } from "vite-plus/test";

import { summarizeT3ToolCalls, type T3ToolSummaryCall } from "./t3ToolSummary.ts";

function completed(input: unknown, output?: unknown): T3ToolSummaryCall {
  return { input, output, outcome: "completed" };
}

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

  it("counts a pull request or issue once however many calls name it", () => {
    const label = (action: Parameters<typeof summarizeT3ToolCalls>[0], inputs: unknown[]) =>
      summarizeT3ToolCalls(
        action,
        inputs.map((input) => completed(input)),
      ).label;
    expect(
      label("read-pr", [{ number: 42 }, { number: 42, include: ["diff"] }, { number: 7 }]),
    ).toBe("Read 2 pull requests");
    // Each thread's project says which repository a bare number is in.
    expect(
      label("watch-pr", [
        { threadId: "thread-1", number: 7 },
        { threadId: "thread-2", number: 7 },
      ]),
    ).toBe("Watching 2 pull requests");
    expect(
      label("comment-issue", [
        { key: "ENG-7", body: "a" },
        { key: "eng-7", body: "b" },
      ]),
    ).toBe("Commented on 1 issue");
    // The server cuts a long input down to a summary, and a provider can report none.
    const cut = { summary: '{"number":7,"body":"…', truncated: true };
    expect(label("update-pr", [cut, cut])).toBe("Updated 2 pull requests");
    expect(label("read-issue", [{}, {}])).toBe("Read 2 issues");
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
