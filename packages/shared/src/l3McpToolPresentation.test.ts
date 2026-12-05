import { describe, expect, it } from "vite-plus/test";

import {
  L3_MCP_TOOL_NAMES,
  resolveL3McpSummaryAction,
  resolveL3McpToolDefinition,
  resolveL3McpToolPresentation,
} from "./l3McpToolPresentation.ts";

describe("resolveL3McpToolPresentation", () => {
  it("recognizes every L3 tool across provider prefixes and completion suffixes", () => {
    for (const tool of L3_MCP_TOOL_NAMES) {
      const presentation = resolveL3McpToolPresentation(tool);
      for (const prefix of [
        "mcp__l3-code__",
        "mcp__l3_code__",
        "mcp__l3code__",
        "L3-code.",
        "l3code.",
        "l3-code-direct.",
        "mcp__l3_code_direct__",
        "l3_code/",
        "l3code:",
        "mcp_l3-code_",
        "L3 Code ",
        "l3-code · ",
      ]) {
        expect(resolveL3McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveL3McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });

  it("matches OpenCode 2's per-thread server names, whose thread ids hold underscores", () => {
    expect(
      resolveL3McpToolPresentation("l3-code-thread_opencode2-adapter_delegate_task")?.displayName,
    ).toBe("Delegate a child task");
    expect(resolveL3McpToolPresentation("l3-code-thread_opencode2-adapter_not_a_tool")).toBeNull();
  });
});

describe("resolveL3McpToolDefinition", () => {
  it("labels an action tool call as the action it ran", () => {
    expect(
      resolveL3McpToolDefinition("mcp__l3-code__preview_act", { action: "type" })?.labels,
    ).toEqual(resolveL3McpToolDefinition("preview_type")?.labels);
    expect(resolveL3McpToolDefinition("l3_thread_transfer", { action: "fork" })?.displayName).toBe(
      resolveL3McpToolDefinition("l3_thread_fork")?.displayName,
    );
    expect(resolveL3McpToolDefinition("preview_act", { action: "unknown" })?.labels[2]).toBe(
      "Used",
    );
  });
});

describe("resolveL3McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveL3McpSummaryAction("mcp__l3-code__l3_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveL3McpSummaryAction("l3_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveL3McpSummaryAction("l3_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveL3McpSummaryAction("l3_thread_configure", {})).toBe("thread-configuration");
    expect(resolveL3McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveL3McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
