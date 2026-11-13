import { describe, expect, it } from "vite-plus/test";

import { summarizeT3ToolCalls, type T3ToolSummaryCall } from "./t3ToolSummary.ts";

function completed(input: unknown, output?: unknown): T3ToolSummaryCall {
  return { input, output, outcome: "completed" };
}

describe("summarizeT3ToolCalls", () => {
  it("summarizes pipeline tools by run", () => {
    const run = { runId: "pipeline-run:one", threadId: "thread-parent" };
    expect(
      summarizeT3ToolCalls("pipeline-start", [
        completed({ pipeline: "Feature delivery" }, run),
        completed({ pipeline: "Feature delivery" }, run),
      ]).label,
    ).toBe("Started 1 pipeline");
    expect(
      summarizeT3ToolCalls("pipeline-status", [completed({}, run), completed({}, run)]).label,
    ).toBe("Checked pipeline status 2 times");
    expect(summarizeT3ToolCalls("pipeline-cancel", [completed({}, run)]).label).toBe(
      "Requested cancellation of 1 pipeline run",
    );
    expect(
      summarizeT3ToolCalls("pipeline-save", [completed({}, { pipelineId: "pipeline:one" })]).label,
    ).toBe("Saved 1 pipeline");
    expect(
      summarizeT3ToolCalls("pipeline-delete", [completed({}, { pipelineId: "pipeline:one" })])
        .label,
    ).toBe("Deleted 1 pipeline");
    expect(summarizeT3ToolCalls("pipeline-list", [completed({}, { pipelines: [] })]).label).toBe(
      "Listed pipelines 1 time",
    );
    expect(summarizeT3ToolCalls("pipeline-run-list", [completed({}, { runs: [] })]).label).toBe(
      "Listed pipeline runs 1 time",
    );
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
