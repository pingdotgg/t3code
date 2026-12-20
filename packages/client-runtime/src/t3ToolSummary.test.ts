import { describe, expect, it } from "vite-plus/test";

import { resolveT3McpSummaryAction } from "@t3tools/shared/t3McpToolPresentation";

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

  it("reads a provider install as an install, finished only once it succeeded", () => {
    const input = { instanceId: "codex" };
    const action = resolveT3McpSummaryAction("mcp__t3-code__t3_provider_install", input)!;
    expect(summarizeT3ToolCalls(action, [completed(input, { phase: "downloading" })]).label).toBe(
      "Started installing 1 provider CLI",
    );
    expect(
      summarizeT3ToolCalls(action, [
        completed(input, { phase: "downloading" }),
        completed(input, { phase: "succeeded" }),
      ]).label,
    ).toBe("Installed 1 provider CLI");
    // The row keeps "Started installing" unless its own result says the install finished.
    expect(t3ToolOutcomeLabel(action, completed(input, { phase: "downloading" }))).toBeUndefined();
    expect(t3ToolOutcomeLabel(action, completed(input, { phase: "succeeded" }))).toBe(
      "Installed 1 provider CLI",
    );
  });
});
