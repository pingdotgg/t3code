import { describe, expect, it } from "vite-plus/test";

import {
  summarizeT3ToolCalls,
  t3ToolOutcomeLabel,
  type T3ToolSummaryCall,
} from "./t3ToolSummary.ts";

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

  it("distinguishes enabling and clearing user notification in single and batched summaries", () => {
    const enable = completed({ notify: true }, { notifyUser: true });
    const clear = completed({ notify: false }, { notifyUser: false });
    const failedClear: T3ToolSummaryCall = {
      input: { notify: false },
      output: { isError: true },
      outcome: "failed",
    };
    const failedEnable: T3ToolSummaryCall = {
      input: {},
      output: { isError: true },
      outcome: "failed",
    };

    expect(t3ToolOutcomeLabel("notify-user", enable)).toBeUndefined();
    expect(t3ToolOutcomeLabel("notify-user", failedClear)).toBeUndefined();
    expect(t3ToolOutcomeLabel("notify-user", clear)).toBe("Cleared user notification");
    expect(t3ToolOutcomeLabel("notify-user", completed({ notify: false }))).toBe(
      "Cleared user notification",
    );

    expect(summarizeT3ToolCalls("notify-user", [enable])).toEqual({
      label: "Notified the user 1 time",
      failedCount: 0,
    });
    expect(summarizeT3ToolCalls("notify-user", [clear])).toEqual({
      label: "Cleared user notification 1 time",
      failedCount: 0,
    });
    expect(summarizeT3ToolCalls("notify-user", [enable, clear])).toEqual({
      label: "Notified the user 1 time, cleared 1",
      failedCount: 0,
    });
    expect(summarizeT3ToolCalls("notify-user", [failedClear])).toEqual({
      label: "Tried to clear user notification 1 time",
      failedCount: 1,
    });
    expect(summarizeT3ToolCalls("notify-user", [failedEnable, failedClear])).toEqual({
      label: "Tried to update user notification 2 times",
      failedCount: 2,
    });
  });
});
