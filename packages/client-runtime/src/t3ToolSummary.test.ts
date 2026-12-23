import { describe, expect, it } from "vite-plus/test";

import { compactT3McpToolOutput } from "@t3tools/shared/toolOutput";

import { summarizeT3ToolCalls, type T3ToolSummaryCall } from "./t3ToolSummary.ts";

function completed(input: unknown, output?: unknown): T3ToolSummaryCall {
  return { input, output, outcome: "completed" };
}

describe("summarizeT3ToolCalls", () => {
  it("counts each pull request and issue once, however its calls named it", () => {
    const pullRequest = (number: number) =>
      compactT3McpToolOutput("pull_request_read", {
        host: "github.com",
        repository: "pingdotgg/t3code",
        number,
        url: `https://github.com/pingdotgg/t3code/pull/${number}`,
        state: "open",
      });
    expect(
      summarizeT3ToolCalls("read-pr", [
        completed({}, pullRequest(42)),
        completed({ include: ["diff"] }, pullRequest(42)),
        completed({ url: "https://github.com/pingdotgg/t3code/pull/42" }, pullRequest(42)),
        completed({ number: 7 }, pullRequest(7)),
      ]).label,
    ).toBe("Read 2 pull requests");
    // Providers that keep results as text carry a diff whole, and a result can be missing.
    const withDiff = compactT3McpToolOutput("pull_request_read", [
      {
        type: "text",
        text: JSON.stringify({
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 42,
          state: "open",
          diff: { patch: "x".repeat(20_000) },
        }),
      },
    ]);
    expect(
      summarizeT3ToolCalls("read-pr", [
        completed({}, pullRequest(42)),
        completed({ include: ["diff"] }, withDiff),
        completed({ url: "https://github.com/pingdotgg/t3code/pull/42" }, { state: "open" }),
        completed({ host: "GitHub.com", repository: "pingdotgg/T3code", number: 42 }),
      ]).label,
    ).toBe("Read 1 pull request");
    const issue = (scope: string) =>
      compactT3McpToolOutput("comment_on_issue", {
        projectId: "project-1",
        tracker: "linear",
        host: "linear.app",
        scope,
        key: "ENG-7",
      });
    expect(
      summarizeT3ToolCalls("comment-issue", [
        completed({ key: "ENG-7" }, issue("eng")),
        completed({ url: "https://linear.app/t3/issue/ENG-7" }, issue("eng")),
        completed({ key: "ENG-7", projectId: "project-2" }, issue("ops")),
      ]).label,
    ).toBe("Commented on 2 issues");
    // History stored before results named their target: the input tells calls apart, and a call
    // that names nothing counts on its own.
    expect(
      summarizeT3ToolCalls("update-pr", [
        completed({ number: 42, title: "a" }, { state: "open" }),
        completed({ number: 42, addLabels: ["b"] }, { state: "open" }),
        completed({ title: "c" }),
        completed({ title: "d" }),
      ]).label,
    ).toBe("Updated 3 pull requests");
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
